import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { hostedBindings } from "./adapter.mjs";
import { importBundle, verifyBundle, decryptEnvelope, SOURCE_COMMIT } from "../import.mjs";
import { appendReceipt, measureRecovery, readReceipts } from "../receipts.mjs";

const exec = promisify(execFile);
const api = "/api/tfe/v2";
const fixtureHost = /^https:\/\/terrapod-recovery-[a-f0-9]{12}-(?:control-worker|cold|ops)\.[a-z0-9-]+\.workers\.dev$/;

async function privateJSON(path) {
  assert.equal((await stat(path)).mode & 0o077, 0, "fixture credentials must be private");
  return JSON.parse(await readFile(path, "utf8"));
}

async function main() {
  const opt = await privateJSON(process.argv[2]);
  const { source, target, ops, sourceOps, targetOps, workspace, name, port, gateway, tofu, evidence } = opt;
  for (const origin of [source, target, ops, sourceOps, targetOps]) assert.match(origin, fixtureHost);
  assert.equal(new Set([source, target, ops, sourceOps, targetOps]).size, 5);
  const parsed = [source,target,ops,sourceOps,targetOps].map(value => new URL(value));
  const m = parsed.map(url => /^(terrapod-recovery-[a-f0-9]{12})-(control-worker|cold|ops)\.([a-z0-9-]+)\.workers\.dev$/.exec(url.hostname));
  assert.ok(m.every(Boolean));
  assert.deepEqual(m.map(x => x[2]),['control-worker','control-worker','cold','ops','ops']);
  assert.equal(m[0][1],m[3][1]); assert.equal(m[1][1],m[4][1]);
  assert.equal(new Set([m[0][1],m[1][1],m[2][1]]).size,3);
  assert.equal(new Set(m.map(x=>x[3])).size,1);
  assert.ok(parsed.every(url => url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password && !url.port));
  assert.match(workspace, /^ws-[a-f0-9-]{36}$/);
  assert.match(name, /^recovery-[a-f0-9]{12}$/);
  assert.equal(port, 38988, "loopback port must match the hosted control fixture");
  const { ADMIN_TOKEN, TRANSFER_TOKEN } = await privateJSON(opt.controlSecrets);
  const { TOKEN } = await privateJSON(opt.opsSecrets);
  const sourceToken = (await privateJSON(opt.sourceOpsSecrets)).TOKEN;
  const targetToken = (await privateJSON(opt.targetOpsSecrets)).TOKEN;
  const sourceBinding = hostedBindings({origin:sourceOps, token:sourceToken}), targetBinding = hostedBindings({origin:targetOps,token:targetToken});
  for (const value of [ADMIN_TOKEN, TRANSFER_TOKEN, TOKEN, sourceToken, targetToken]) assert.match(value, /^[a-f0-9]{64}$/);
  const call = async (verb, side) => {
    const response = await fetch(ops + "/cold", {
      method: "POST", headers: { authorization: "Bearer " + TOKEN, "content-type": "application/json" },
      body: JSON.stringify({ verb, ...(side ? { side } : {}) }),
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error("Cold fixture " + verb + " failed with HTTP " + response.status);
    return (await response.json()).value;
  };

  const dir = await mkdtemp(join(tmpdir(), "terrapod-hosted-cold-"));
  const journal = join(dir, "observer.ndjson");
  let active = source;
  let child;
  const router = createServer(async (req, res) => {
    try {
      if (!active) return res.writeHead(503).end();
      const headers = new Headers(Object.entries(req.headers).filter(([key]) => key !== "host"));
      headers.set("accept-encoding", "identity");
      const upstream = await fetch(new URL(req.url, active), {
        method: req.method, headers, redirect: "manual",
        ...(["GET", "HEAD"].includes(req.method) ? {} : { body: Readable.toWeb(req), duplex: "half" }),
      });
      res.writeHead(upstream.status, Object.fromEntries(upstream.headers));
      if (upstream.body) Readable.fromWeb(upstream.body).pipe(res);
      else res.end();
    } catch {
      res.writeHead(502).end();
    }
  });
  try {
    router.listen(0, "127.0.0.1");
    await once(router, "listening");
    const client = "http://127.0.0.1:" + router.address().port;
    const stopGateway = async () => {
      if (child && child.exitCode === null && child.signalCode === null) {
        const stopped = once(child, "exit");
        child.kill();
        await stopped;
      }
    };
    const startGateway = async control => {
      const check = createServer();
      check.listen(port, "127.0.0.1");
      await once(check, "listening");
      await new Promise(resolve => check.close(resolve));
      child = spawn(gateway, [], {
        env: { ...process.env, TP_CONTROL_URL: control, TP_TRANSFER_TOKEN: TRANSFER_TOKEN,
          TP_LISTEN: "127.0.0.1:" + port, TP_ALLOW_LOCAL_HTTP: "true" },
        stdio: "ignore",
      });
      for (let i = 0; i < 80; i++) {
        if (child.exitCode !== null || child.signalCode !== null) throw new Error("Fixture transfer gateway exited");
        if ((await fetch("http://127.0.0.1:" + port + "/healthz").catch(() => null))?.status === 204) return;
        await delay(100);
      }
      throw new Error("Fixture transfer gateway is unavailable");
    };
    await startGateway(source);
    await call("setup");
    assert.equal((await fetch(target + api + "/ping")).status, 503, "target app is closed before promotion");
    const minted = await fetch(source + "/api/v1/workspaces/" + workspace + "/tokens", {
      method: "POST", headers: { authorization: "Bearer " + ADMIN_TOKEN },
    });
    assert.equal(minted.status, 201);
    const { token } = (await minted.json()).data;
    const cli = join(dir, "fixture.tfrc");
    await writeFile(cli, 'host "terrapod.example" { services = { "tfe.v2" = "' + client + api + '/" } }\n' +
      'credentials "terrapod.example" { token = "' + token + '" }\n', { mode: 0o600 });
    await writeFile(join(dir, "main.tf"), 'terraform {\n cloud {\n hostname = "terrapod.example"\n organization = "default"\n' +
      ' workspaces { name = "' + name + '" }\n }\n}\n');
    const command = (...args) => exec(tofu, args, {
      cwd: dir, timeout: 30000, env: { ...process.env, TF_CLI_CONFIG_FILE: cli, TF_IN_AUTOMATION: "1", CHECKPOINT_DISABLE: "1" },
    });
    const statePath = join(dir, "canary.tfstate");
    const write = async (serial, lineage) => {
      await writeFile(statePath, JSON.stringify({ version: 4, terraform_version: "1.12.0", serial, lineage, resources: [],
        outputs: { canary: { value: String(serial), type: "string", sensitive: false } } }), { mode: 0o600 });
      await command("state", "push", statePath);
      return Date.now();
    };
    await command("init", "-no-color", "-input=false");
    const preFaultAck = await write(1, randomUUID());
    const before = await call("capture");
    const w = await sourceBinding.db.prepare("SELECT * FROM workspaces WHERE id = ?").bind(workspace).first();
    const states = (await sourceBinding.db.prepare("SELECT * FROM state_versions WHERE workspace_id = ?").bind(workspace).all()).results;
    const configs = (await sourceBinding.db.prepare("SELECT * FROM configuration_versions WHERE workspace_id = ?").bind(workspace).all()).results;
    assert.equal(configs.length, 0, "this cold fixture has no configuration versions");
    assert.equal(states.length, 1, "this drill covers exactly one committed state");
    const bundleDir = join(dir,"bundle"); await mkdir(join(bundleDir,"objects"),{recursive:true,mode:0o700});
    const versions = [];
    for (const row of states) {
      assert.ok(row.committed_at && row.upload_id && row.sha256);
      const transfer = await sourceBinding.db.prepare("SELECT wrapped_key FROM transfers WHERE id = ? AND version_id = ?").bind(row.upload_id,row.id).first();
      await assert.rejects(targetBinding.broker.fetch("https://broker/unwrap",{method:"POST",body:JSON.stringify({context:row.upload_id,wrapped:transfer.wrapped_key})}), /Fixture operation failed/, "target broker must reject source wrapped key");
      const response = await sourceBinding.broker.fetch("https://broker/unwrap",{method:"POST",body:JSON.stringify({context:row.upload_id,wrapped:transfer.wrapped_key})});
      const object = await sourceBinding.state.get(row.object_key); assert.ok(object);
      const plaintext = decryptEnvelope(Buffer.from(await object.arrayBuffer()),(await response.json()).key);
      assert.equal(createHash("sha256").update(plaintext).digest("hex"),row.sha256);
      await writeFile(join(bundleDir,"objects",row.sha256),plaintext,{mode:0o600});
      versions.push({id:row.id,serial:row.serial,lineage:row.lineage,sha256:row.sha256,createdAt:row.created_at,committedAt:row.committed_at,deletedAt:row.deleted_at});
    }
    assert.equal(before.sha256,versions.find(v=>v.id===w.latest_version)?.sha256);
    await writeFile(join(bundleDir,"manifest.json"),JSON.stringify({schemaVersion:1,sourceCommit:SOURCE_COMMIT,checkpoint:{sequence:1,committedAt:before.committed_at},workspaces:[{id:w.id,name:w.name,currentVersionId:w.latest_version,lockOwner:w.lock_owner,fence:w.fence,stateDiverged:w.state_diverged,createdAt:w.created_at,states:versions,configurations:[]}]}),{mode:0o600});
    await appendReceipt(journal,{side:"source",outcome:"acknowledged",operationId:before.id,sequence:1,committedAt:before.committed_at*1000,acknowledgedAt:preFaultAck,observedAt:Date.now(),digest:before.sha256});
    for (const path of [...versions.map(v => join(bundleDir,'objects',v.sha256)), join(bundleDir,'manifest.json'), join(bundleDir,'objects'), bundleDir]) {
      const file = await open(path,'r'); try { await file.sync(); } finally { await file.close(); }
    }
    active = null;
    const faultAt = Date.now();
    assert.equal((await fetch(client + api + "/ping")).status, 503);
    await call("close");
    assert.equal((await fetch(source + api + "/ping")).status,503,"source control must be closed after fault");
    const blocked = await fetch(sourceOps + '/ops', {method:'POST',headers:{authorization:'Bearer '+sourceToken,'content-type':'application/json'},body:JSON.stringify({op:'query',method:'first',statement:{sql:'SELECT id FROM workspaces WHERE id = ?',args:[workspace]}})});
    assert.equal(blocked.status,503,"source data adapter must be closed after fault");
    await importBundle({bundleDir,...targetBinding}); await verifyBundle({bundleDir,...targetBinding});
    await call("promote");
    await stopGateway();
    await startGateway(target);
    active = target;
    const restored = JSON.parse((await command("state", "pull")).stdout);
    assert.equal(restored.serial, before.serial);
    assert.equal(restored.lineage, before.lineage);
    const targetAck = await write(before.serial + 1, before.lineage);
    const after = await call("probe");
    const afterRow = await targetBinding.db.prepare("SELECT * FROM state_versions WHERE id = ?").bind(after.id).first();
    const afterTransfer = await targetBinding.db.prepare("SELECT wrapped_key FROM transfers WHERE id = ? AND version_id = ?").bind(afterRow.upload_id,afterRow.id).first();
    const unwrap = await targetBinding.broker.fetch("https://broker/unwrap",{method:"POST",body:JSON.stringify({context:afterRow.upload_id,wrapped:afterTransfer.wrapped_key})});
    const afterObject = await targetBinding.state.get(afterRow.object_key); assert.ok(afterObject);
    const afterPlain = decryptEnvelope(Buffer.from(await afterObject.arrayBuffer()),(await unwrap.json()).key);
    assert.equal(createHash("sha256").update(afterPlain).digest("hex"),after.sha256);
    assert.ok(after.serial > before.serial);
    await appendReceipt(journal, {
      side: "target", outcome: "acknowledged", operationId: after.id, sequence: 2,
      committedAt: Math.max(faultAt, after.committed_at * 1000), acknowledgedAt: targetAck, observedAt: Date.now(), digest: after.sha256,
    });
    const receipts = await readReceipts(journal);
    const result = measureRecovery({ faultAt, recoverableAtFault: 1, receipts });
    assert.deepEqual(result.missingAcknowledged, []);
    const report = { scenario: "cold", environment: "hosted-cloudflare-with-loopback-gateway", fixtureScope: "one acknowledged state, no configurations",
      fault: "canonical fixture route unavailable", faultAt, preprovisionedTarget: true, sourceAccessAfterFault: "D1 fence and authority controls only", recoveredSequence: 1, receipts, ...result };
    if (evidence) { const file = await open(evidence,"wx",0o600); try { await file.writeFile(JSON.stringify(report,null,2) + "\n"); await file.sync(); } finally { await file.close(); } }
    console.log(JSON.stringify(report));
    assert.equal(report.rpoStatus, "pass");
    assert.equal(report.rtoStatus, "pass");
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    router.closeAllConnections();
    await new Promise(resolve => router.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error("Hosted cold drill failed:", error.message);
  process.exitCode = 1;
});

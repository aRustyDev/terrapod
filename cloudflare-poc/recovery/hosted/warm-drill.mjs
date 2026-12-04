import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { appendReceipt, measureRecovery, readReceipts } from "../receipts.mjs";

const exec = promisify(execFile);
const api = "/api/tfe/v2";
const fixtureHost = /^https:\/\/terrapod-recovery-[a-f0-9]{12}-(?:control-worker|warm)\.[a-z0-9-]+\.workers\.dev$/;

async function privateJSON(path) {
  assert.equal((await stat(path)).mode & 0o077, 0, "fixture credentials must be private");
  return JSON.parse(await readFile(path, "utf8"));
}

async function main() {
  const opt = await privateJSON(process.argv[2]);
  const { source, target, ops, workspace, name, port, gateway, tofu, evidence } = opt;
  for (const origin of [source, target, ops]) assert.match(origin, fixtureHost);
  assert.equal(new Set([source, target, ops]).size, 3);
  assert.match(workspace, /^ws-[a-f0-9-]{36}$/);
  assert.match(name, /^recovery-[a-f0-9]{12}$/);
  assert.equal(port, 38988, "loopback port must match the hosted control fixture");
  const { ADMIN_TOKEN, TRANSFER_TOKEN } = await privateJSON(opt.controlSecrets);
  const { TOKEN } = await privateJSON(opt.opsSecrets);
  for (const value of [ADMIN_TOKEN, TRANSFER_TOKEN, TOKEN]) assert.match(value, /^[a-f0-9]{64}$/);
  const call = async (verb, side) => {
    const response = await fetch(ops + "/warm", {
      method: "POST", headers: { authorization: "Bearer " + TOKEN, "content-type": "application/json" },
      body: JSON.stringify({ verb, ...(side ? { side } : {}) }),
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error("Warm fixture " + verb + " failed with HTTP " + response.status);
    return (await response.json()).value;
  };

  const dir = await mkdtemp(join(tmpdir(), "terrapod-hosted-warm-"));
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
    if (process.argv[3] === "--resume-empty") {
      assert.equal(await call("probe", "source"), null, "Cannot resume a drill that already committed");
    } else {
      await call("setup");
    }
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
    const before = await call("probe", "source");
    await appendReceipt(journal, {
      side: "source", outcome: "acknowledged", operationId: before.id, sequence: before.sequence,
      committedAt: before.committedAt * 1000, acknowledgedAt: preFaultAck, observedAt: Date.now(), digest: before.sha256,
    });
    const replayed = await call("replay");
    assert.ok(replayed.sequence >= before.sequence);
    active = null;
    const faultAt = Date.now();
    assert.equal((await fetch(client + api + "/ping")).status, 503);
    await call("close");
    await call("promote");
    assert.equal((await fetch(source + api + "/workspaces/" + workspace + "/actions/lock", {
      method: "POST", headers: { authorization: "Bearer " + token },
    })).status, 503);
    await stopGateway();
    await startGateway(target);
    active = target;
    const restored = JSON.parse((await command("state", "pull")).stdout);
    assert.equal(restored.serial, before.serial);
    assert.equal(restored.lineage, before.lineage);
    const targetAck = await write(before.serial + 1, before.lineage);
    const after = await call("probe", "target");
    assert.ok(after.serial > before.serial);
    await appendReceipt(journal, {
      side: "target", outcome: "acknowledged", operationId: after.id, sequence: replayed.sequence + 1,
      committedAt: Math.max(faultAt, after.committedAt * 1000), acknowledgedAt: targetAck, observedAt: Date.now(), digest: after.sha256,
    });
    const result = measureRecovery({ faultAt, recoverableAtFault: replayed.sequence, receipts: await readReceipts(journal) });
    assert.deepEqual(result.missingAcknowledged, []);
    const report = { scenario: "warm", environment: "hosted-cloudflare-with-loopback-gateway",
      fault: "canonical fixture route unavailable", recoveredSequence: replayed.sequence, ...result };
    if (evidence) await writeFile(evidence, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" });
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
  console.error("Hosted warm drill failed:", error.message);
  process.exitCode = 1;
});

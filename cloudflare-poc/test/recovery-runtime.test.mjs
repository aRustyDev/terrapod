import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { installFence, closeWriter, initializeAuthority, promote } from "../recovery/fence.mjs";
import { decryptEnvelope, importBundle, SOURCE_COMMIT, verifyBundle } from "../recovery/import.mjs";
import { appendReceipt, digestBytes, measureRecovery, readReceipts } from "../recovery/receipts.mjs";
import { followerStatus, initializeFollower, installJournal, readJournal, replayJournal, sealFollower } from "../recovery/warm.mjs";

const run = promisify(execFile);
const project = new URL("../", import.meta.url);
const api = "/api/tfe/v2";
const ws = "ws-77c6ae2e-b4cf-4d32-9fcd-5a5e6271b359";
const lineage = "b59cb88a-a30d-4ed7-8da8-cbf6104f7774";
const secret = () => randomBytes(32).toString("hex");

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

function requestOptions(request) {
  const { method, headers } = request;
  const body = ["GET", "HEAD"].includes(method) ? undefined : Readable.toWeb(request);
  return { method, headers, ...(body ? { body, duplex: "half" } : {}), redirect: "manual" };
}

async function script(relative) {
  const result = await build({
    entryPoints: [new URL(relative, project).pathname], bundle: true, format: "esm",
    platform: "node", write: false, external: ["cloudflare:workers"],
  });
  return result.outputFiles[0].text;
}

async function runtime({ publicOrigin, gateway, control, broker, credentials, seed = true }) {
  const options = { compatibilityDate: "2026-11-18", compatibilityFlags: ["nodejs_compat"] };
  const pool = new Miniflare(convertV4MiniflareOptions({ host: "127.0.0.1", workers: [
    { ...options, name: "control", modules: [{ type: "ESModule", path: "control.mjs", contents: control }],
      bindings: {
        ADMIN_TOKEN: credentials.admin, TRANSFER_TOKEN: credentials.transfer, RUNNER_TOKEN: secret(),
        GRANT_SIGNING_KEY: credentials.grant, PUBLIC_URL: publicOrigin, TRANSFER_URL: gateway, LOCAL_STAGING: "true",
      },
      d1Databases: { DB: "control-db", AUTHORITY: "authority" },
      r2Buckets: { STATE: "state", STAGING: "staging", ARTIFACTS: "artifacts", SECRET_DOCS: "secrets" },
      serviceBindings: { BROKER: "broker" },
      durableObjects: {
        STATE_EVENTS: { className: "StateEvents", useSQLite: true },
        WORKSPACE_LISTS: { className: "WorkspaceLists", useSQLite: true },
      },
      queueProducers: { OUTBOX: "recovery-outbox" },
    },
    { ...options, name: "broker", modules: [{ type: "ESModule", path: "broker.mjs", contents: broker }],
      bindings: { ENCRYPTION_ROOT: credentials.root } },
  ] }));
  try {
    const db = await pool.getD1Database("DB");
    const dir = new URL("migrations/", project);
    for (const file of (await readdir(dir)).filter(name => name.endsWith(".sql")).sort()) {
      const sql = await readFile(new URL(file, dir), "utf8");
      for (const statement of sql.trim().split(/\n(?=CREATE|ALTER|DROP)/)) await db.prepare(statement.trim()).run();
    }
    if (seed) {
      await db.prepare("INSERT INTO workspaces(id,name,created_at,execution_mode) VALUES (?,'recovery-fixture',unixepoch(),'local')").bind(ws).run();
    }
    return {
      pool, db, authority: await pool.getD1Database("AUTHORITY"), bucket: await pool.getR2Bucket("STATE"),
      artifacts: await pool.getR2Bucket("ARTIFACTS"), broker: await pool.getWorker("broker"), incoming: await pool.getWorker("control"),
    };
  } catch (error) {
    await pool.dispose();
    throw error;
  }
}

async function decoded(node, state, transfer) {
  const response = await node.broker.fetch("https://broker/unwrap", {
    method: "POST", body: JSON.stringify({ context: transfer.id, wrapped: transfer.wrapped_key }),
  });
  assert.equal(response.status, 200, "fixture key must decrypt");
  const { key } = await response.json();
  const object = await node.bucket.get(state.object_key);
  assert.ok(object, "fixture data object must exist");
  const bytes = Buffer.from(await object.arrayBuffer());
  const plaintext = decryptEnvelope(bytes, key);
  assert.equal(digestBytes(plaintext), state.sha256, "fixture plaintext must match");
  return { bytes, plaintext };
}

async function observe(node) {
  const state = await node.db.prepare(
    "SELECT s.*,t.wrapped_key FROM workspaces w JOIN state_versions s ON s.id=w.latest_version " +
    "JOIN transfers t ON t.id=s.upload_id WHERE w.id=?").bind(ws).first();
  assert.ok(state);
  await decoded(node, state, { id: state.upload_id, wrapped_key: state.wrapped_key });
  return state;
}

for (const scenario of ["warm", "cold"]) test("stock OpenTofu can write after verified " + scenario + " recovery", {
  skip: !process.env.TP_TOFU_BIN, timeout: 120_000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "terrapod-warm-"));
  const journalPath = join(dir, "observer.ndjson");
  let active;
  const router = createServer(async (request, response) => {
    try {
      if (!active) return response.writeHead(503).end();
      const upstream = await active.incoming.fetch(new URL(request.url, origin), requestOptions(request));
      response.writeHead(upstream.status, Object.fromEntries(upstream.headers));
      if (upstream.body) Readable.fromWeb(upstream.body).pipe(response);
      else response.end();
    } catch {
      response.writeHead(502).end();
    }
  });
  t.after(async () => {
    router.closeAllConnections();
    await new Promise(resolve => router.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const origin = "http://127.0.0.1:" + await listen(router);
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  const ingest = "http://127.0.0.1:" + port;
  const gateway = join(dir, "gateway");
  const [control, broker] = await Promise.all([
    script("src/index.ts"), script("src/broker.ts"),
    run("go", ["build", "-o", gateway, "."], { cwd: new URL("transfer/", project) }),
  ]);
  const credentials = { transfer: secret(), admin: secret(), root: secret(), grant: secret() };
  const gatewayProcess = spawn(gateway, [], {
    env: { ...process.env, TP_CONTROL_URL: origin, TP_TRANSFER_TOKEN: credentials.transfer,
      TP_LISTEN: "127.0.0.1:" + port, TP_ALLOW_LOCAL_HTTP: "true" },
    stdio: "ignore",
  });
  t.after(() => {
    if (gatewayProcess.exitCode === null) gatewayProcess.kill();
  });
  for (let attempt = 0; attempt < 80; attempt++) {
    if ((await fetch(ingest + "/healthz").catch(() => null))?.status === 204) break;
    if (attempt === 79) throw new Error("Transfer gateway unavailable");
    await delay(50);
  }
  const settings = { publicOrigin: origin, gateway: ingest, control, broker, credentials };
  const nodes = [];
  t.after(async () => { for (const node of nodes) await node.pool.dispose(); });
  const source = await runtime(settings);
  nodes.push(source);
  const target = await runtime({ ...settings, seed: scenario === "warm" });
  nodes.push(target);
  active = source;
  await installJournal(source.db);
  await installFence(source.db, "source-01", true);
  await initializeAuthority(source.authority, "source-01");
  const mint = await fetch(origin + "/api/v1/workspaces/" + ws + "/tokens", {
    method: "POST", headers: { authorization: "Bearer " + credentials.admin },
  });
  assert.equal(mint.status, 201);
  const { token } = (await mint.json()).data;
  const cli = join(dir, "cli.tfrc");
  await writeFile(cli, 'host "terrapod.example" { services = { "tfe.v2" = "' + origin + api + '/" } }\n' +
    'credentials "terrapod.example" { token = "' + token + '" }\n', { mode: 0o600 });
  await writeFile(join(dir, "main.tf"), 'terraform {\n cloud {\n hostname = "terrapod.example"\n organization = "default"\n' +
    ' workspaces { name = "recovery-fixture" }\n }\n}\n');
  const tofu = (...args) => run(process.env.TP_TOFU_BIN, args, {
    cwd: dir, timeout: 20_000, env: { ...process.env, TF_CLI_CONFIG_FILE: cli, TF_IN_AUTOMATION: "1", CHECKPOINT_DISABLE: "1" },
  });
  const statePath = join(dir, "canary.tfstate");
  const write = async (serial, stateLineage = lineage) => {
    await writeFile(statePath, JSON.stringify({
      version: 4, terraform_version: "1.12.0", serial, lineage: stateLineage,
      outputs: { canary: { value: String(serial), type: "string", sensitive: false } }, resources: [],
    }), { mode: 0o600 });
    await tofu("state", "push", statePath);
    return Date.now();
  };
  await tofu("init", "-no-color", "-input=false");
  const sourceAck = await write(1);
  const sourceState = await observe(source);
  const journal = await readJournal(source.db, 0);
  const commit = journal.find(entry => entry.kind === "commit");
  assert.ok(commit);
  await appendReceipt(journalPath, {
    side: "source", outcome: "acknowledged", operationId: sourceState.id, sequence: commit.sequence,
    committedAt: sourceState.committed_at * 1000, acknowledgedAt: sourceAck, observedAt: Date.now(), digest: sourceState.sha256,
  });
  const sequence = journal.at(-1).sequence;
  const bundleDir = join(dir, "bundle");
  const importArgs = { bundleDir, db: target.db, state: target.bucket, artifacts: target.artifacts, broker: target.broker };
  if (scenario === "warm") {
    await initializeFollower(target.db, 0);
    await replayJournal(target.db, journal, async (state, transfer) => {
      const { bytes } = await decoded(source, state, transfer);
      await target.bucket.put(state.object_key, bytes);
      await decoded(target, state, transfer);
    });
    assert.equal((await followerStatus(target.db)).sequence, sequence);
    await sealFollower(target.db, sequence);
    await installFence(target.db, "target-01", false);
  } else {
    const { plaintext } = await decoded(source, sourceState, { id: sourceState.upload_id, wrapped_key: sourceState.wrapped_key });
    const workspace = await source.db.prepare("SELECT * FROM workspaces WHERE id=?").bind(ws).first();
    await mkdir(join(bundleDir, "objects"), { recursive: true, mode: 0o700 });
    await writeFile(join(bundleDir, "objects", sourceState.sha256), plaintext, { mode: 0o600 });
    // Use the beta.7 portable schema for this separately acknowledged PoC snapshot.
    await writeFile(join(bundleDir, "manifest.json"), JSON.stringify({
      schemaVersion: 1, sourceCommit: SOURCE_COMMIT,
      checkpoint: { sequence, committedAt: sourceState.committed_at },
      workspaces: [{ id: ws, name: workspace.name, currentVersionId: sourceState.id, lockOwner: workspace.lock_owner,
        fence: workspace.fence, stateDiverged: workspace.state_diverged, createdAt: workspace.created_at,
        configurations: [], states: [{ id: sourceState.id, serial: sourceState.serial, lineage: sourceState.lineage,
          sha256: sourceState.sha256, createdAt: sourceState.created_at, committedAt: sourceState.committed_at, deletedAt: null }] }],
    }), { mode: 0o600 });
  }
  active = null;
  const faultAt = Date.now();
  assert.equal((await fetch(origin + api + "/ping")).status, 503);
  await closeWriter(source.db, "source-01");
  if (scenario === "cold") {
    await importBundle(importArgs);
    const bearer = JSON.parse(journal.find(entry => entry.kind === "token").payload);
    await target.db.prepare("INSERT INTO workspace_tokens VALUES (?,?,?)").bind(bearer.hash, bearer.workspace_id, bearer.principal).run();
    await initializeFollower(target.db, sequence);
    await sealFollower(target.db, sequence);
    await installFence(target.db, "target-01", false);
  }
  await promote({
    authority: source.authority, source: source.db, target: target.db, sourceNode: "source-01", targetNode: "target-01",
    operation: scenario + "-drill-01", sequence, verify: async () => {
      if (scenario === "cold") await verifyBundle(importArgs);
      assert.equal((await observe(target)).sha256, sourceState.sha256);
    },
  });
  const stale = await source.incoming.fetch(origin + api + "/workspaces/" + ws + "/actions/lock", {
    method: "POST", headers: { authorization: "Bearer " + token },
  });
  assert.equal(stale.status, 503);
  active = target;
  const pulled = JSON.parse((await tofu("state", "pull")).stdout);
  assert.equal(pulled.serial, sourceState.serial);
  const targetAck = await write(sourceState.serial + 1, sourceState.lineage);
  const targetState = await observe(target);
  assert.ok(targetState.serial > sourceState.serial);
  await appendReceipt(journalPath, {
    side: "target", outcome: "acknowledged", operationId: targetState.id, sequence: sequence + 1,
    committedAt: Math.max(faultAt, targetState.committed_at * 1000), acknowledgedAt: targetAck,
    observedAt: Date.now(), digest: targetState.sha256,
  });
  const result = measureRecovery({ faultAt, recoverableAtFault: sequence, receipts: await readReceipts(journalPath) });
  assert.equal(result.rpoStatus, "pass");
  assert.equal(result.rtoStatus, "pass");
  assert.deepEqual(result.missingAcknowledged, []);
  t.diagnostic(JSON.stringify({ scenario, ...result }));
  if (process.env.TP_RUNTIME_EVIDENCE_DIR) {
    await writeFile(join(process.env.TP_RUNTIME_EVIDENCE_DIR, scenario + ".json"), JSON.stringify({
      scenario, environment: "local-miniflare", fault: "canonical fixture unavailable", recoveredSequence: sequence, ...result,
    }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  }
});

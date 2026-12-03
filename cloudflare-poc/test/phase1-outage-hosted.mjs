import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

// This drill intentionally disconnects only the disposable scale queue. Never
// point it at the primary deployment. The finally block restores the consumer.
const [secretsPath, gatewayPath, receiptPath] = process.argv.slice(2);
assert.ok(secretsPath && gatewayPath && receiptPath, "Supply secrets, gateway binary and receipt paths");
const { ADMIN_TOKEN, TRANSFER_TOKEN, PUBLIC_URL } = JSON.parse(await readFile(secretsPath, "utf8"));
assert.equal(PUBLIC_URL, "https://terrapod-scale.example.test");
const queue = "20b564491c8d485181f59cdd82bd2ce4";
const database = "3ade28d3-860f-43ed-96d0-f41a6db9053d";
const cfPath = "./node_modules/.bin/cf";
const api = "/api/tfe/v2";
const gatewayOrigin = "http://127.0.0.1:18788";
const cli = (...args) => execFileSync(cfPath, args, { encoding: "utf8", timeout: 30000 });
const consumers = () => JSON.parse(cli("queues", "consumers", "list", "--queue-id", queue).replace(/^result_info:.*\n/, ""));
const createConsumer = () => cli("queues", "consumers", "create", queue, "--type", "worker",
  "--script-name", "terrapod-phase1-scale-control", "--dead-letter-queue", "terrapod-phase1-scale-state-outbox-dead",
  "--settings-batch-size", "10", "--settings-max-retries", "3", "--settings-max-wait-time-ms", "5000",
  "--settings-retry-delay", "0");
const query = workspace => JSON.parse(cli("d1", "query", database, "--sql",
  "SELECT o.id, o.workspace_id, o.kind, o.created_at, o.delivered_at, s.serial FROM outbox o JOIN state_versions s ON s.id=o.id WHERE o.workspace_id='" + workspace + "' ORDER BY s.serial"))[0].results;
async function request(path, method = "GET", input) {
  return fetch(new URL(path, PUBLIC_URL), { method, signal: AbortSignal.timeout(30000),
    headers: { authorization: "Bearer " + ADMIN_TOKEN, "content-type": "application/json" },
    body: input === undefined ? undefined : JSON.stringify(input) });
}
async function expect(response, status) {
  assert.equal(response.status, status, `Unexpected HTTP status ${response.status}`);
  if (status === 204) return null;
  return response.json();
}
async function eventually(check, description) {
  for (let i = 0; i < 30; i++) {
    if (await check()) return;
    await delay(2000);
  }
  throw new Error("Timed out waiting for " + description);
}
const gateway = spawn(gatewayPath, [], { stdio: ["ignore", "ignore", "pipe"], env: {
  ...process.env, TP_CONTROL_URL: PUBLIC_URL, TP_TRANSFER_TOKEN: TRANSFER_TOKEN,
  TP_ALLOW_LOCAL_HTTP: "true", TP_LISTEN: "127.0.0.1:18788",
} });
let detached = false;
try {
  await eventually(async () => (await fetch(gatewayOrigin + "/readyz").catch(() => null))?.status === 204, "gateway readiness");
  const name = "queue-outage-" + randomBytes(6).toString("hex");
  const workspace = (await expect(await request(api + "/organizations/default/workspaces", "POST", {
    data: { attributes: { name, "execution-mode": "local" } },
  }), 201)).data.id;
  assert.match(workspace, /^ws-[a-f0-9-]+$/);
  await expect(await request(api + "/workspaces/" + workspace + "/actions/lock", "POST", {}), 200);
  const lineage = "outage-" + randomBytes(8).toString("hex");
  async function commit(serial) {
    const bytes = JSON.stringify({ version: 4, terraform_version: "1.12.4", serial, lineage, outputs: {}, resources: [] });
    const md5 = createHash("md5").update(bytes).digest("hex");
    const reservation = (await expect(await request(api + "/workspaces/" + workspace + "/state-versions", "POST", {
      data: { type: "state-versions", attributes: { serial, lineage, md5 } },
    }), 201)).data;
    const signed = new URL(reservation.attributes["hosted-state-upload-url"]);
    const upload = await fetch(gatewayOrigin + signed.pathname + signed.search, {
      method: "PUT", body: bytes, signal: AbortSignal.timeout(60000),
    });
    assert.equal(upload.status, 200, "encrypted staging and state commit");
    return reservation.id;
  }
  await commit(0);
  await eventually(async () => query(workspace).some(row => row.serial === 0 && row.delivered_at), "preflight delivery");
  const existing = consumers();
  assert.equal(existing.length, 1);
  assert.equal(existing[0].script, "terrapod-phase1-scale-control");
  cli("queues", "consumers", "delete", existing[0].consumer_id, "--queue-id", queue, "--force");
  detached = true;
  assert.equal(consumers().length, 0);
  const first = await commit(1);
  const second = await commit(2);
  await delay(7000);
  const pending = query(workspace);
  assert.equal(pending.length, 3);
  assert.equal(pending[1].delivered_at, null);
  assert.equal(pending[2].delivered_at, null);
  createConsumer();
  detached = false;
  await eventually(async () => query(workspace).every(row => row.delivered_at), "outbox replay");
  const older = pending[1];
  const { delivered_at, ...event } = older;
  cli("queues", "messages", "push", queue, "--body", JSON.stringify({ body: event, content_type: "json" }));
  cli("queues", "messages", "push", queue, "--body", JSON.stringify({ body: event, content_type: "json" }));
  await delay(8000);
  const latest = await expect(await request(api + "/workspaces/" + workspace + "/state-events"), 200);
  assert.equal(latest.event.id, second);
  assert.equal(latest.event.serial, 2);
  const receipt = { workspace, preflight: true, outagePending: [first, second], recovered: true,
    duplicateOlderMessages: 2, latestVersion: latest.event.id, latestSerial: latest.event.serial };
  await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600 });
  console.log(JSON.stringify(receipt));
} finally {
  if (detached) {
    try { createConsumer(); } catch (error) { console.error("CRITICAL: restore the isolated queue consumer manually", error.message); }
  }
  gateway.kill("SIGTERM");
}

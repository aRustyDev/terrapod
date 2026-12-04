import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { api, client, job, workspace } from "./smoke.mjs";

const [origin, secretPath, image] = process.argv.slice(2);
const { FIXTURE_CREDENTIALS, NATIVE_INPUTS } = JSON.parse(await readFile(secretPath, "utf8"));
const credentials = JSON.parse(FIXTURE_CREDENTIALS);
const pinned = JSON.parse(NATIVE_INPUTS);
const call = client((path, options) => fetch(new URL(path, origin), options), credentials);
await call("/readyz", { expected: 204 });
const template = await call(api + "/job-templates", {
  method: "POST", expected: 201, data: { ...job("Native Container proof"), credentials: [], survey: [] },
});
const workflow = await call(api + "/workflow-templates", { method: "POST", expected: 201, data: {
  "workspace-id": workspace, name: "Native Container gate",
  nodes: [{ id: "gate", kind: "approval", "timeout-ms": 240_000 },
    { id: "configure", kind: "job", "template-id": template.id }],
  edges: [{ from: "gate", to: "configure", on: "success" }],
} });
const launch = await call(api + "/workflow-templates/" + workflow.id + "/launch", {
  method: "POST", key: randomUUID(), data: {}, expected: 201,
});
const path = api + "/launches/" + launch.id;
const dispatch = path + "/actions/dispatch-container";
await call(dispatch, { method: "POST", expected: 409 });
await call(path + "/nodes/gate/actions/approve", { method: "POST", expected: 403 });
await call(path + "/nodes/gate/actions/approve", { method: "POST", actor: "approver" });
await call(dispatch, { method: "POST", actor: "reader", expected: 403 });
const started = await fetch(new URL(dispatch, origin), {
  method: "POST", headers: { Authorization: "Bearer " + credentials.users.operator },
});
assert.equal(started.status, 202, await started.text());
console.log(JSON.stringify({ launch: launch.id, dispatched: true }));

let record;
for (let i = 0; i < 100; i++) {
  record = await call(path);
  if (["succeeded", "failed", "reconciling"].includes(record.attributes.status)) break;
  await delay(2500);
}
const node = record.attributes.nodes.find(node => node.id === "configure");
const logPath = path + "/artifacts/configure/log";
const artifact = async (kind, token) => fetch(new URL(path + "/artifacts/configure/" + kind, origin), {
  headers: token ? { Authorization: "Bearer " + token } : {},
});
if (record.attributes.status !== "succeeded") {
  const logs = await artifact("log", credentials.users.reader);
  console.error(JSON.stringify({ status: record.attributes.status, node: node.status,
    log: logs.ok ? (await logs.text()).slice(-1800) : logs.status }));
}
assert.equal(record.attributes.status, "succeeded");
assert.equal(node.job.image, image);
assert.equal(node.job.inventory.digest, pinned.inventoryDigest);
assert.deepEqual(node.result.hosts, [{ host: "fixture", status: "changed" }]);
assert.equal((await artifact("log")).status, 401);
assert.equal((await artifact("log", credentials.users.outsider)).status, 404);
const receipt = {};
for (const kind of ["log", "events", "payloads"]) {
  const fetched = await artifact(kind, credentials.users.reader);
  assert.equal(fetched.status, 200, kind + " " + logPath);
  const bytes = Buffer.from(await fetched.arrayBuffer());
  const hash = createHash("sha256").update(bytes).digest("hex");
  assert.equal(hash, fetched.headers.get("x-artifact-sha256"));
  if (kind === "log") assert.match(bytes.toString(), /TP_REAL_CONTAINER_RECEIPT/);
  receipt[kind] = { hash, bytes: bytes.length };
}
console.log(JSON.stringify({ launch: launch.id, image, result: "succeeded", host: "changed",
  approval: "separate approver", artifacts: receipt }));

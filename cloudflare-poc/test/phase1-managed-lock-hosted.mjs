import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const [secretsPath, receiptPath] = process.argv.slice(2);
assert.ok(secretsPath && receiptPath, "Supply the isolated secrets file and receipt path");
const { ADMIN_TOKEN, PUBLIC_URL } = JSON.parse(await readFile(secretsPath, "utf8"));
assert.equal(PUBLIC_URL, "https://terrapod-scale.example.test");
async function request(path, method = "GET", input) {
  return fetch(new URL(path, PUBLIC_URL), { method, signal: AbortSignal.timeout(30000),
    headers: { authorization: "Bearer " + ADMIN_TOKEN, "content-type": "application/json" },
    body: input === undefined ? undefined : JSON.stringify(input) });
}
const api = "/api/tfe/v2";
let response = await request(api + "/organizations/default/workspaces", "POST", {
  data: { attributes: { name: "managed-lock-" + randomBytes(6).toString("hex") } },
});
assert.equal(response.status, 201);
const workspace = (await response.json()).data.id;
const actions = api + "/workspaces/" + workspace + "/actions/";
response = await request(actions + "lock", "POST", { reason: "scheduled maintenance" });
assert.equal(response.status, 200);
assert.equal((await response.json()).data.attributes["lock-reason"], "scheduled maintenance");
const config = { configuration: 'resource "terraform_data" "test" { input = "fixture" }' };
assert.equal((await request("/api/v1/workspaces/" + workspace + "/managed-runs", "POST", config)).status, 409);
const bytes = JSON.stringify({ version: 4, serial: 0, lineage: "manual-lock-test", outputs: {}, resources: [] });
assert.equal((await request(api + "/workspaces/" + workspace + "/state-versions", "POST", {
  data: { type: "state-versions", attributes: { serial: 0, lineage: "manual-lock-test",
    md5: createHash("md5").update(bytes).digest("hex") } },
})).status, 409);
assert.equal((await request(actions + "unlock", "POST")).status, 200);
response = await request("/api/v1/workspaces/" + workspace + "/managed-runs", "POST", config);
assert.equal(response.status, 201);
const run = (await response.json()).data.id;
assert.equal((await request(actions + "force-unlock", "POST")).status, 409);
assert.equal((await request("/api/v1/runs/" + run + "/actions/cancel", "POST")).status, 200);
const receipt = { workspace, run, manualLock: true, blockedManagedRun: true, blockedStateWrite: true,
  runForceUnlockRejected: true, cancelled: true };
await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600 });
console.log(JSON.stringify(receipt));

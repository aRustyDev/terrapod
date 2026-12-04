import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export async function lifecycle(origin, admin, receiptPath) {
  const api = "/api/tfe/v2", suffix = randomBytes(6).toString("hex");
  const receipt = { schema: "terrapod.lifecycle.v1", workspaces: [], versions: [], completed: false };
  const save = () => writeFile(receiptPath, JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600 });
  await writeFile(receiptPath, JSON.stringify(receipt) + "\n", { mode: 0o600, flag: "wx" });
  async function req(path, method = "GET", input, token = admin) {
    return fetch(new URL(path, origin), { method, headers: { authorization: "Bearer " + token,
      ...(input === undefined ? {} : { "content-type": "application/vnd.api+json" }) },
      ...(input === undefined ? {} : { body: JSON.stringify(input) }), redirect: "manual" });
  }
  async function expect(response, status, label) { assert.equal(response.status, status, label + " HTTP " + response.status); return response; }
  async function data(response, status, label) { return (await (await expect(response, status, label)).json()).data; }
  async function create(name) {
    const item = await data(await req(api + "/organizations/default/workspaces", "POST", { data: { attributes: { name: `lifecycle-${suffix}-${name}` } } }), 201, "create workspace");
    receipt.workspaces.push(item.id); await save(); return item;
  }
  const ws = await create("source"), other = await create("other"), base = api + "/workspaces/" + ws.id;
  assert.equal(ws.attributes["execution-mode"], "agent");
  const scoped = (await data(await req("/api/v1/workspaces/" + other.id + "/tokens", "POST"), 201, "mint scoped token")).token;
  await expect(await req(base, "GET", undefined, scoped), 404, "deny cross-workspace read");
  await expect(await req(base, "PATCH", { data: { attributes: { name: `lifecycle-${suffix}-denied` } } }, scoped), 404, "deny cross-workspace update");
  const updated = await data(await req(base, "PATCH", { data: { attributes: { name: `lifecycle-${suffix}-renamed`, "execution-mode": "local" } } }), 200, "enable local mode");
  assert.equal(updated.attributes["execution-mode"], "local");
  const listed = await (await expect(await req(api + "/organizations/default/workspaces?search%5Bname%5D=" + encodeURIComponent(updated.attributes.name)), 200, "list workspace")).json();
  assert.ok(listed.data.some(item => item.id === ws.id));
  await expect(await req(base + "/actions/lock", "POST"), 200, "lock workspace");
  await expect(await req(base, "PATCH", { data: { attributes: { "execution-mode": "remote" } } }), 409, "reject locked mode change");
  const lineage = "lifecycle-" + suffix;
  async function commit(serial) {
    const bytes = JSON.stringify({ version: 4, terraform_version: "1.12.4", serial, lineage, outputs: {}, resources: [], marker: "fixture-" + serial });
    const md5 = createHash("md5").update(bytes).digest("hex");
    const version = await data(await req(base + "/state-versions", "POST", { data: { attributes: { serial, lineage, md5 } } }), 201, "reserve state");
    receipt.versions.push(version.id); await save();
    await expect(await fetch(version.attributes["hosted-state-upload-url"], { method: "PUT", body: bytes, redirect: "manual" }), 200, "upload state");
    return data(await req(base + "/current-state-version"), 200, "read committed state");
  }
  const old = await commit(0), latest = await commit(1);
  await expect(await req(base + "/actions/unlock", "POST"), 200, "unlock workspace");
  const rollbackPath = "/api/v1/state-versions/" + old.id + "/actions/rollback";
  await expect(await req(rollbackPath, "POST", undefined, scoped), 404, "deny cross-workspace rollback");
  const rolled = await data(await req(rollbackPath, "POST"), 201, "rollback state");
  receipt.versions.push(rolled.id); await save(); assert.equal(rolled.attributes.serial, 2);
  const read = await (await expect(await fetch(rolled.attributes["hosted-state-download-url"]), 200, "read rolled state")).json();
  assert.equal(read.serial, 2); assert.equal(read.marker, "fixture-0");
  const history = await (await expect(await req(base + "/state-versions"), 200, "list history")).json();
  assert.ok([old.id, latest.id, rolled.id].every(id => history.data.some(version => version.id === id)));
  await expect(await req("/api/v1/state-versions/" + rolled.id + "/manage", "DELETE"), 409, "protect current state");
  await expect(await req("/api/v1/state-versions/" + old.id + "/manage", "DELETE"), 204, "delete historical state");
  await expect(await fetch(old.attributes["hosted-state-download-url"]), 404, "revoke deleted state download");
  await expect(await req(base, "PATCH", { data: { attributes: { "execution-mode": "remote" } } }), 200, "disable local mode");
  await expect(await req(base + "/actions/lock", "POST"), 200, "lock remote workspace");
  const denied = JSON.stringify({ version: 4, serial: 3, lineage, outputs: {}, resources: [] });
  await expect(await req(base + "/state-versions", "POST", { data: { attributes: { serial: 3, lineage, md5: createHash("md5").update(denied).digest("hex") } } }), 409, "reject local state in remote mode");
  await expect(await req(base + "/actions/unlock", "POST"), 200, "unlock remote workspace");
  await expect(await req(base, "DELETE"), 204, "delete workspace");
  await expect(await req(base), 404, "deleted workspace hidden");
  await expect(await fetch(rolled.attributes["hosted-state-download-url"]), 404, "revoke deleted workspace download");
  const restored = await data(await req("/api/v1/deleted-workspaces/" + ws.id + "/restore", "POST", { data: { attributes: { name: `lifecycle-${suffix}-restored` } } }), 201, "restore workspace");
  receipt.workspaces.push(restored.id); await save();
  const current = await data(await req(api + "/workspaces/" + restored.id + "/current-state-version"), 200, "read restored state");
  const restoredState = await (await expect(await fetch(current.attributes["hosted-state-download-url"]), 200, "download restored state")).json();
  assert.equal(restoredState.serial, 2); assert.equal(restoredState.marker, "fixture-0");
  await expect(await req(api + "/workspaces/" + restored.id + "/current-state-version", "GET", undefined, scoped), 404, "deny cross-workspace restored state");
  receipt.versions.push(current.id); receipt.completed = true; await save();
  console.log(JSON.stringify({ check: "hosted-workspace-state-lifecycle", receipt: receiptPath, workspaces: receipt.workspaces, versions: receipt.versions }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [secretsPath, fixture] = process.argv.slice(2);
  assert.ok(secretsPath && fixture, "Supply protected secrets and fixture directory");
  const secrets = JSON.parse(await readFile(secretsPath, "utf8")), prefix = process.env.TP_QUAL_PREFIX;
  assert.match(prefix ?? "", /^terrapod-qual-[a-f0-9]{8,20}$/);
  assert.equal(new URL(secrets.PUBLIC_URL).origin, `https://${prefix}.terrapod.example.test`);
  await lifecycle(secrets.PUBLIC_URL, secrets.ADMIN_TOKEN, join(fixture, "lifecycle.json"));
}

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { build } from "esbuild";

const script = await build({ entryPoints: ["src/configuration-transfer.ts"], bundle: true, format: "esm", platform: "node", write: false });
const { configurationTransferRoute } = await import("data:text/javascript;base64," + Buffer.from(script.outputFiles[0].text).toString("base64"));
const workspace = "ws-00000000-0000-0000-0000-000000000001", version = "cv-00000000-0000-0000-0000-000000000002";
const actor = "usr-" + "a".repeat(64), secret = "fixture-token", signing = "a".repeat(64);

async function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  for (const name of ["0001_control.sql", "0002_managed_runs.sql", "0007_configuration_versions.sql", "0010_identity.sql", "0015_configuration_identity_fence.sql", "0018_deleted_workspaces.sql", "0021_configuration_transfers.sql"]) {
    sqlite.exec(await readFile("migrations/" + name, "utf8"));
  }
  sqlite.prepare("INSERT INTO workspaces (id,name,created_at) VALUES (?,?,unixepoch())").run(workspace, "fixture");
  sqlite.prepare("INSERT INTO identity_principals VALUES (?,?,?,?)").run(actor, "fixture", "subject", null);
  sqlite.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES (?,?,unixepoch()+3600)").run("hash", actor);
  sqlite.prepare("INSERT INTO identity_grants VALUES (?,?,?)").run(actor, workspace, "config:upload");
  const expiry = Math.floor(Date.now() / 1000) + 900;
  sqlite.prepare("INSERT INTO configuration_versions (id,workspace_id,actor,source,status,auto_queue_runs,speculative,grant_expires,created_at,identity_token_hash) VALUES (?,?,?,'fixture','pending',0,0,?,unixepoch(),'hash')")
    .run(version, workspace, actor, expiry);
  const DB = { prepare(sql) { const statement = sqlite.prepare(sql); return { bind(...params) {
    return { async first() { return statement.get(...params) ?? null; }, async run() { return statement.run(...params); },
      async all() { return { results: statement.all(...params) }; } };
  } }; } };
  const bucket = () => {
    const values = new Map();
    return { values, async put(key, body, options = {}) {
      if (values.has(key) && options.onlyIf) return null;
      const bytes = Buffer.from(await new Response(body).arrayBuffer());
      const item = { bytes, size: bytes.length, httpEtag: '"etag"', customMetadata: options.customMetadata };
      values.set(key, item); return item;
    }, async get(key) { const item = values.get(key); return item && { ...item, body: new Response(item.bytes).body }; },
    async head(key) { return values.get(key) ?? null; }, async delete(key) { values.delete(key); } };
  };
  const env = { DB, STAGING: bucket(), ARTIFACTS: bucket(), TRANSFER_TOKEN: secret, GRANT_SIGNING_KEY: signing,
    LOCAL_STAGING: "true", PUBLIC_URL: "http://127.0.0.1:1234", BROKER: { async fetch() {
      return Response.json({ key: "A".repeat(43), wrapped: "wrapped-test-key" });
    } } };
  const token = expiry + "." + createHmac("sha256", signing).update(["configuration-upload", version, expiry].join("\n")).digest("base64url");
  return { sqlite, env, token };
}
function request(path, method, input) {
  return new Request("http://127.0.0.1:1234" + path, { method, headers: { authorization: "Bearer " + secret },
    body: input === undefined ? undefined : typeof input === "object" && !Buffer.isBuffer(input) ? JSON.stringify(input) : input });
}

test("configuration transfer commits staged ciphertext and records its wrapped key", async () => {
  const { sqlite, env, token } = await fixture(), startPath = `/internal/configurations/${version}/start`;
  const start = await configurationTransferRoute(request(startPath, "POST", { token }), env, startPath);
  const { transferId } = await start.json();
  const stagePath = `/internal/configurations/${version}/stage/${transferId}`;
  const ciphertext = Buffer.alloc(16 + 8 + 2 * 20, 7);
  const staged = await configurationTransferRoute(request(stagePath, "PUT", ciphertext), env, stagePath);
  const commitPath = `/internal/configurations/${version}/commit/${transferId}`;
  const receipt = { size: 8, sha256: "a".repeat(64), etag: staged.headers.get("etag") };
  assert.equal((await configurationTransferRoute(request(commitPath, "POST", receipt), env, commitPath)).status, 200);
  const row = sqlite.prepare("SELECT status,size,encryption_transfer_id FROM configuration_versions WHERE id=?").get(version);
  assert.equal(row.status, "uploaded"); assert.equal(row.size, 8); assert.equal(row.encryption_transfer_id, transferId);
  assert.equal(sqlite.prepare("SELECT wrapped_key FROM configuration_transfers WHERE id=?").get(transferId).wrapped_key, "wrapped-test-key");
  assert.equal((await configurationTransferRoute(request(commitPath, "POST", receipt), env, commitPath)).status, 200);
  await assert.rejects(configurationTransferRoute(request(commitPath, "POST", { ...receipt, sha256: "b".repeat(64) }), env, commitPath), { status: 409 });
  sqlite.close();
});

test("configuration commit rejects a grant revoked after staging", async () => {
  const { sqlite, env, token } = await fixture(), startPath = `/internal/configurations/${version}/start`;
  const { transferId } = await (await configurationTransferRoute(request(startPath, "POST", { token }), env, startPath)).json();
  const stagePath = `/internal/configurations/${version}/stage/${transferId}`;
  await configurationTransferRoute(request(stagePath, "PUT", Buffer.alloc(64)), env, stagePath);
  sqlite.prepare("DELETE FROM identity_grants WHERE principal_id=?").run(actor);
  const commitPath = `/internal/configurations/${version}/commit/${transferId}`;
  await assert.rejects(configurationTransferRoute(request(commitPath, "POST", { size: 8, sha256: "a".repeat(64), etag: '"etag"' }), env, commitPath), { status: 409 });
  assert.equal(sqlite.prepare("SELECT status FROM configuration_versions WHERE id=?").get(version).status, "pending");
  assert.equal(env.ARTIFACTS.values.size, 0);
  sqlite.close();
});

test("workspace deletion prevents a configuration transfer from committing", async () => {
  const { sqlite, env, token } = await fixture(), startPath = `/internal/configurations/${version}/start`;
  const { transferId } = await (await configurationTransferRoute(request(startPath, "POST", { token }), env, startPath)).json();
  const stagePath = `/internal/configurations/${version}/stage/${transferId}`;
  await configurationTransferRoute(request(stagePath, "PUT", Buffer.alloc(64)), env, stagePath);
  sqlite.prepare("UPDATE workspaces SET deleted_at=unixepoch(),deleted_by='admin' WHERE id=?").run(workspace);
  const commitPath = `/internal/configurations/${version}/commit/${transferId}`;
  await assert.rejects(configurationTransferRoute(request(commitPath, "POST", { size: 8, sha256: "a".repeat(64), etag: '"etag"' }), env, commitPath), { status: 404 });
  assert.equal(sqlite.prepare("SELECT status FROM configuration_versions WHERE id=?").get(version).status, "pending");
  assert.equal(env.ARTIFACTS.values.size, 0);
  sqlite.close();
});

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { build } from "esbuild";

const result = await build({ entryPoints: ["src/configuration-versions.ts"], bundle: true,
  format: "esm", platform: "node", write: false });
const url = "data:text/javascript;base64," + Buffer.from(result.outputFiles[0].text).toString("base64");
const { createConfigurationVersion, getConfigurationVersion, readConfigurationVersion, uploadConfigurationVersion } = await import(url);

async function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  for (const name of ["0001_control.sql", "0002_managed_runs.sql", "0007_configuration_versions.sql", "0010_identity.sql", "0015_configuration_identity_fence.sql", "0018_deleted_workspaces.sql"]) {
    sqlite.exec(await readFile("migrations/" + name, "utf8"));
  }
  sqlite.exec("INSERT INTO workspaces (id, name, created_at) VALUES ('ws-test', 'test', 1)");
  const DB = { prepare(sql) { return { bind(...params) {
    const statement = sqlite.prepare(sql);
    return { async first() { return statement.get(...params) ?? null; } };
  } }; } };
  const objects = new Map();
  const ARTIFACTS = { async put(key, stream) {
    const value = await new Response(stream).arrayBuffer();
    objects.set(key, Buffer.from(value));
    return { size: value.byteLength };
  }, async delete(key) { objects.delete(key); } };
  return { sqlite, env: { DB, ARTIFACTS, PUBLIC_URL: "https://example.test", GRANT_SIGNING_KEY: "a".repeat(32) }, objects };
}

test("configuration upload grants are scoped, one-use, and absent from reads", async () => {
  const { sqlite, env, objects } = await fixture();
  const create = new Request("https://example.test/api/tfe/v2/workspaces/ws-test/configuration-versions", {
    method: "POST", body: JSON.stringify({ data: { type: "configuration-versions" } }),
  });
  const reserved = (await (await createConfigurationVersion(create, env, "ws-test", "admin")).json()).data;
  assert.equal(reserved.attributes.status, "pending");
  assert.equal(reserved.attributes["auto-queue-runs"], true);
  const item = await getConfigurationVersion(env, reserved.id);
  const read = (await (await readConfigurationVersion(create, env, item)).json()).data;
  assert.equal(new URL(read.attributes["upload-url"]).search, "");
  const signed = new URL(reserved.attributes["upload-url"]);
  const invalid = new URL(signed); invalid.searchParams.set("token", "bad");
  await assert.rejects(uploadConfigurationVersion(new Request(invalid, { method: "PUT", body: "tar" }), env, item.id), { status: 403 });
  assert.equal((await uploadConfigurationVersion(new Request(signed, { method: "PUT", body: "tar" }), env, item.id)).status, 200);
  const uploaded = await getConfigurationVersion(env, item.id);
  assert.equal(uploaded.status, "uploaded");
  assert.equal(objects.get(uploaded.object_key).toString(), "tar");
  await assert.rejects(uploadConfigurationVersion(new Request(signed, { method: "PUT", body: "tar" }), env, item.id), { status: 409 });
  sqlite.close();
});

test("revoked identity tokens cannot finish a staged configuration upload", async () => {
  const { sqlite, env, objects } = await fixture();
  sqlite.exec("INSERT INTO identity_principals VALUES ('usr-fixture','provider','subject',NULL)");
  sqlite.exec("INSERT INTO identity_grants VALUES ('usr-fixture','ws-test','config:upload')");
  sqlite.exec("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES ('token-hash','usr-fixture',unixepoch()+3600)");
  const create = new Request("https://example.test/", { method: "POST", body: JSON.stringify({ data: {} }) });
  const reserved = (await (await createConfigurationVersion(create, env, "ws-test", "usr-fixture", "token-hash")).json()).data;
  const store = env.ARTIFACTS.put;
  env.ARTIFACTS.put = async (...args) => {
    const result = await store(...args);
    sqlite.exec("UPDATE identity_tokens SET revoked_at=unixepoch() WHERE token_hash='token-hash'");
    return result;
  };
  await assert.rejects(uploadConfigurationVersion(new Request(reserved.attributes["upload-url"], { method: "PUT", body: "tar" }), env, reserved.id), { status: 409 });
  assert.equal(objects.size, 0);
  assert.equal((await getConfigurationVersion(env, reserved.id)).status, "pending");
  sqlite.close();
});

test("workspace deletion prevents an in-flight direct configuration commit", async () => {
  const { sqlite, env, objects } = await fixture();
  const create = new Request("https://example.test/", { method: "POST", body: JSON.stringify({ data: {} }) });
  const reserved = (await (await createConfigurationVersion(create, env, "ws-test", "admin")).json()).data;
  const store = env.ARTIFACTS.put;
  env.ARTIFACTS.put = async (...args) => {
    const result = await store(...args);
    sqlite.exec("UPDATE workspaces SET deleted_at=unixepoch(),deleted_by='admin' WHERE id='ws-test'");
    return result;
  };
  await assert.rejects(uploadConfigurationVersion(new Request(reserved.attributes["upload-url"], { method: "PUT", body: "tar" }), env, reserved.id), { status: 409 });
  assert.equal(objects.size, 0);
  assert.equal(sqlite.prepare("SELECT status FROM configuration_versions WHERE id=?").get(reserved.id).status, "pending");
  await assert.rejects(getConfigurationVersion(env, reserved.id), { status: 404 });
  await assert.rejects(createConfigurationVersion(new Request("https://example.test/", { method: "POST", body: JSON.stringify({ data: {} }) }), env, "ws-test", "admin"), { status: 409 });
  sqlite.close();
});

test("parallel upload grants commit one immutable archive", async () => {
  const { sqlite, env, objects } = await fixture();
  const create = new Request("https://example.test/", { method: "POST", body: JSON.stringify({ data: {} }) });
  const reserved = (await (await createConfigurationVersion(create, env, "ws-test", "admin")).json()).data;
  const signed = reserved.attributes["upload-url"];
  const outcomes = await Promise.allSettled(["one", "two"].map(bytes =>
    uploadConfigurationVersion(new Request(signed, { method: "PUT", body: bytes }), env, reserved.id)));
  assert.equal(outcomes.filter(x => x.status === "fulfilled").length, 1);
  assert.equal(outcomes.filter(x => x.status === "rejected" && x.reason.status === 409).length, 1);
  assert.equal(objects.size, 1);
  sqlite.close();
});

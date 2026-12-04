import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { build } from "esbuild";

const bundle = await build({ entryPoints: ["src/operator-gateway.ts"], bundle: true, format: "esm", platform: "node", write: false });
const { operatorGatewayRoute } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64"));
const workspace = "ws-00000000-0000-0000-0000-000000000001";
const principal = "usr-" + "a".repeat(64);

test("private manual gateway reserves once and returns a committed receipt on retry", async () => {
  const sqlite = new DatabaseSync(":memory:");
  for (const name of ["0001_control.sql", "0002_managed_runs.sql", "0009_workspace_state.sql", "0010_identity.sql", "0018_deleted_workspaces.sql", "0019_operator_state.sql", "0026_operator_receipts.sql"]) {
    sqlite.exec(await readFile("migrations/" + name, "utf8"));
  }
  sqlite.prepare("INSERT INTO workspaces (id,name,created_at) VALUES (?,?,unixepoch())").run(workspace, "test");
  sqlite.prepare("INSERT INTO identity_principals VALUES (?,?,?,?)").run(principal, "idp", "subject", null);
  sqlite.prepare("INSERT INTO identity_grants VALUES (?,?,?)").run(principal, workspace, "state:write");
  sqlite.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES (?,?,unixepoch()+3600)").run("fixture-hash", principal);
  const DB = { prepare(sql) { return { bind(...parameters) {
    const statement = sqlite.prepare(sql);
    return { async first() { return statement.get(...parameters) ?? null; } };
  } }; } };
  const env = { DB, TRANSFER_TOKEN: "gateway-secret" };
  const callbacks = {
    async authenticate(authorization, target) {
      assert.equal(authorization, "Bearer user-token"); assert.equal(target, workspace);
      return { id: principal, tokenHash: "fixture-hash", administrator: false };
    },
    uploadGrant() { return "signed-upload"; },
    async result(_authorization, _target, version) { return { data: { id: version } }; },
  };
  async function call(action, value, token = "gateway-secret") {
    const request = new Request(`https://control/internal/state-gateway/workspaces/${workspace}/${action}`,
      { method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify({ authorization: "Bearer user-token", ...value }) });
    return operatorGatewayRoute(request, env, callbacks);
  }
  await assert.rejects(call("authorize", {}, "wrong"), { status: 401 });
  const preview = await (await call("authorize", {})).json();
  const payload = { expectedVersion: preview.currentVersion, serial: preview.nextSerial, lineage: "fixture", md5: "a".repeat(32), inputSHA256: "b".repeat(64) };
  const pending = await (await call("reserve", payload)).json();
  assert.equal(pending.token, "signed-upload");
  await assert.rejects(call("reserve", payload), { status: 409 });
  sqlite.prepare("UPDATE state_versions SET committed_at=unixepoch() WHERE id=?").run(pending.version);
  const retried = await (await call("reserve", { ...payload, expectedVersion: pending.version, serial: 2 })).json();
  assert.deepEqual(retried, { noop: true, version: pending.version });
  sqlite.prepare("DELETE FROM identity_grants WHERE principal_id=?").run(principal);
  await assert.rejects(call("reserve", { ...payload, expectedVersion: pending.version, serial: 2 }), { status: 409 });
  sqlite.close();
});

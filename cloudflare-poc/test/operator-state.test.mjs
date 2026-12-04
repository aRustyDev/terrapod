import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { build } from "esbuild";

const bundle = await build({ entryPoints: ["src/operator-state.ts"], bundle: true, format: "esm", platform: "node", write: false });
const { previewOperatorState, reserveOperatorState, reapExpiredOperatorReservations, findOperatorReceipt } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64"));
const workspace = "ws-00000000-0000-0000-0000-000000000001";
const principal = "usr-" + "a".repeat(64);
const identity = { id: principal, tokenHash: "fixture-hash", administrator: false };

async function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  for (const name of ["0001_control.sql", "0002_managed_runs.sql", "0007_configuration_versions.sql", "0009_workspace_state.sql", "0010_identity.sql", "0011_tfe_runs.sql", "0012_configured_runs.sql", "0016_saved_plans.sql", "0018_deleted_workspaces.sql", "0019_operator_state.sql", "0026_operator_receipts.sql", "0031_rollback_receipts.sql"]) {
    sqlite.exec(await readFile("migrations/" + name, "utf8"));
  }
  sqlite.prepare("INSERT INTO workspaces (id,name,created_at) VALUES (?,?,unixepoch())").run(workspace, "test");
  sqlite.prepare("INSERT INTO identity_principals VALUES (?,?,?,?)").run(principal, "idp", "subject", null);
  sqlite.prepare("INSERT INTO identity_grants VALUES (?,?,?)").run(principal, workspace, "state:write");
  sqlite.prepare("INSERT INTO identity_grants VALUES (?,?,?)").run(principal, workspace, "state:read");
  sqlite.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES (?,?,unixepoch()+3600)").run("fixture-hash", principal);
  const DB = { prepare(sql) { return { bind(...parameters) {
    const statement = sqlite.prepare(sql);
    return { async first() { return statement.get(...parameters) ?? null; }, async run() { return statement.run(...parameters); } };
  } }; } };
  return { sqlite, env: { DB } };
}

test("rollback preserves history, discards stale plans and converges on retry", async () => {
  const { sqlite, env } = await fixture();
  const first = await reserveOperatorState(env, identity, input(await previewOperatorState(env, workspace, null)));
  sqlite.prepare("UPDATE state_versions SET committed_at=unixepoch() WHERE id=?").run(first);
  const second = await reserveOperatorState(env, identity, input(await previewOperatorState(env, workspace, null)));
  sqlite.prepare("UPDATE state_versions SET committed_at=unixepoch() WHERE id=?").run(second);
  const plan = "run-00000000-0000-0000-0000-000000000099";
  sqlite.prepare("INSERT INTO managed_runs (id,workspace_id,actor,base_version,status,save_plan,created_at,updated_at) VALUES (?,?,?,?, 'planned',1,unixepoch(),unixepoch())").run(plan, workspace, principal, second);
  const preview = await previewOperatorState(env, workspace, first);
  const digest = "d".repeat(64);
  const rollback = await reserveOperatorState(env, identity, input(preview, { sourceVersion: first, kind: "rollback", inputDigest: digest }));
  await assert.rejects(reserveOperatorState(env, identity, input(preview, { sourceVersion: first, kind: "rollback" })), { status: 409 });
  assert.equal(sqlite.prepare("SELECT latest_version FROM workspaces WHERE id=?").get(workspace).latest_version, second);
  sqlite.prepare("UPDATE state_versions SET committed_at=unixepoch() WHERE id=?").run(rollback);
  const row = sqlite.prepare("SELECT latest_version,lock_owner FROM workspaces WHERE id=?").get(workspace);
  assert.equal(row.latest_version, rollback); assert.equal(row.lock_owner, null);
  const copy = sqlite.prepare("SELECT serial,operator_source FROM state_versions WHERE id=?").get(rollback);
  assert.equal(copy.serial, 3); assert.equal(copy.operator_source, first);
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM state_versions WHERE workspace_id=? AND committed_at IS NOT NULL").get(workspace).n, 3);
  assert.equal(sqlite.prepare("SELECT discarded FROM managed_runs WHERE id=?").get(plan).discarded, 1);
  assert.equal(await findOperatorReceipt(env, identity, workspace, digest), rollback);
  sqlite.prepare("DELETE FROM identity_grants WHERE principal_id=?").run(principal);
  assert.equal(await findOperatorReceipt(env, identity, workspace, digest), null);
  await assert.rejects(reserveOperatorState(env, identity, input(await previewOperatorState(env, workspace, first), { sourceVersion: first, kind: "rollback" })), { status: 409 });
  sqlite.close();
});

function input(preview, extra = {}) {
  return { workspace, expectedVersion: preview.currentVersion, sourceVersion: null, serial: preview.nextSerial,
    lineage: "fixture-lineage", md5: "a".repeat(32), reason: "Reviewed replacement", kind: "manual", expectedFence: preview.fence, ...extra };
}

test("operator reservation atomically fences the workspace and rejects competing proposals", async () => {
  const { sqlite, env } = await fixture();
  const preview = await previewOperatorState(env, workspace, null);
  const version = await reserveOperatorState(env, identity, input(preview));
  const row = sqlite.prepare("SELECT lock_owner,fence FROM workspaces WHERE id=?").get(workspace);
  assert.equal(row.lock_owner, "operator:" + version);
  assert.equal(row.fence, 1);
  await assert.rejects(reserveOperatorState(env, identity, input(preview)), { status: 409 });
  sqlite.prepare("UPDATE state_versions SET committed_at=unixepoch() WHERE id=?").run(version);
  const committed = sqlite.prepare("SELECT latest_version,lock_owner,fence FROM workspaces WHERE id=?").get(workspace);
  assert.equal(committed.latest_version, version);
  assert.equal(committed.lock_owner, null);
  assert.equal(committed.fence, 2);
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM audit WHERE workspace_id=? AND action='state.manual.committed'").get(workspace).n, 1);
  sqlite.close();
});

test("revoked grants and tokens are checked in the reservation statement", async () => {
  const { sqlite, env } = await fixture();
  const preview = await previewOperatorState(env, workspace, null);
  sqlite.prepare("DELETE FROM identity_grants WHERE principal_id=?").run(principal);
  await assert.rejects(reserveOperatorState(env, identity, input(preview)), { status: 409 });
  sqlite.prepare("INSERT INTO identity_grants VALUES (?,?,?)").run(principal, workspace, "state:write");
  sqlite.prepare("UPDATE identity_tokens SET revoked_at=unixepoch() WHERE token_hash='fixture-hash'").run();
  await assert.rejects(reserveOperatorState(env, identity, input(preview)), { status: 409 });
  assert.equal(sqlite.prepare("SELECT lock_owner FROM workspaces WHERE id=?").get(workspace).lock_owner, null);
  sqlite.close();
});

test("rollback rejects a lock fence that changed after its source preview", async () => {
  const { sqlite, env } = await fixture();
  const source = await reserveOperatorState(env, identity, input(await previewOperatorState(env, workspace, null)));
  sqlite.prepare("UPDATE state_versions SET committed_at=unixepoch() WHERE id=?").run(source);
  const preview = await previewOperatorState(env, workspace, source);
  sqlite.prepare("UPDATE workspaces SET lock_owner='other', fence=fence+1 WHERE id=?").run(workspace);
  sqlite.prepare("UPDATE workspaces SET lock_owner=NULL, fence=fence+1 WHERE id=?").run(workspace);
  await assert.rejects(reserveOperatorState(env, identity, input(preview, { sourceVersion: source, kind: "rollback" })), { status: 409 });
  assert.equal(sqlite.prepare("SELECT latest_version FROM workspaces WHERE id=?").get(workspace).latest_version, source);
  sqlite.close();
});

test("rollback reservation and retry require a current state-read grant", async () => {
  const { sqlite, env } = await fixture();
  const source = await reserveOperatorState(env, identity, input(await previewOperatorState(env, workspace, null)));
  sqlite.prepare("UPDATE state_versions SET committed_at=unixepoch() WHERE id=?").run(source);
  const preview = await previewOperatorState(env, workspace, source);
  sqlite.prepare("DELETE FROM identity_grants WHERE principal_id=? AND workspace_id=? AND capability='state:read'").run(principal, workspace);
  await assert.rejects(reserveOperatorState(env, identity, input(preview, { sourceVersion: source, kind: "rollback", inputDigest: "e".repeat(64) })), { status: 409 });
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM state_versions WHERE workspace_id=?").get(workspace).n, 1);
  sqlite.prepare("INSERT INTO identity_grants VALUES (?,?,?)").run(principal, workspace, "state:read");
  const rollback = await reserveOperatorState(env, identity, input(preview, { sourceVersion: source, kind: "rollback", inputDigest: "e".repeat(64) }));
  sqlite.prepare("UPDATE state_versions SET committed_at=unixepoch() WHERE id=?").run(rollback);
  assert.equal(await findOperatorReceipt(env, identity, workspace, "e".repeat(64)), rollback);
  sqlite.prepare("DELETE FROM identity_grants WHERE principal_id=? AND workspace_id=? AND capability='state:read'").run(principal, workspace);
  assert.equal(await findOperatorReceipt(env, identity, workspace, "e".repeat(64)), null);
  sqlite.close();
});

test("expired operator reservations release only their own fence", async () => {
  const { sqlite, env } = await fixture();
  const preview = await previewOperatorState(env, workspace, null);
  const version = await reserveOperatorState(env, identity, input(preview));
  sqlite.prepare("UPDATE state_versions SET grant_expires=unixepoch()-1 WHERE id=?").run(version);
  await reapExpiredOperatorReservations(env);
  const row = sqlite.prepare("SELECT lock_owner,fence FROM workspaces WHERE id=?").get(workspace);
  assert.equal(row.lock_owner, null);
  assert.equal(row.fence, 2);
  sqlite.close();
});

test("committed input receipts converge only while current and authorized", async () => {
  const { sqlite, env } = await fixture();
  const digest = "b".repeat(64);
  const preview = await previewOperatorState(env, workspace, null);
  const version = await reserveOperatorState(env, identity, input(preview, { inputDigest: digest }));
  assert.equal(await findOperatorReceipt(env, identity, workspace, digest), null);
  sqlite.prepare("UPDATE state_versions SET committed_at=unixepoch() WHERE id=?").run(version);
  assert.equal(await findOperatorReceipt(env, identity, workspace, digest), version);
  assert.equal(await findOperatorReceipt(env, identity, workspace, "c".repeat(64)), null);
  sqlite.prepare("DELETE FROM identity_grants WHERE principal_id=?").run(principal);
  assert.equal(await findOperatorReceipt(env, identity, workspace, digest), null);
  sqlite.prepare("INSERT INTO identity_grants VALUES (?,?,?)").run(principal, workspace, "state:write");
  const next = await reserveOperatorState(env, identity, input(await previewOperatorState(env, workspace, null), { inputDigest: "c".repeat(64) }));
  sqlite.prepare("UPDATE state_versions SET committed_at=unixepoch() WHERE id=?").run(next);
  assert.equal(await findOperatorReceipt(env, identity, workspace, digest), null);
  assert.equal(await findOperatorReceipt(env, identity, workspace, "c".repeat(64)), next);
  sqlite.close();
});

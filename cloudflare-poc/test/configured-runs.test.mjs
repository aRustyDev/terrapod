import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { build } from "esbuild";

const output = await build({ entryPoints: ["src/runs.ts"], bundle: true, format: "esm", platform: "node", write: false });
const { admitConfiguredRun, claimAttempt, runnerArtifact, assignment, changeRun, runByID } = await import(
  "data:text/javascript;base64," + Buffer.from(output.outputFiles[0].text).toString("base64"));

async function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  for (const name of (await readdir("migrations")).filter(name => /^\d{4}_.+\.sql$/.test(name)).sort()) {
    sqlite.exec(await readFile("migrations/" + name, "utf8"));
  }
  sqlite.exec("INSERT INTO workspaces (id, name, created_at, working_directory) VALUES ('ws-one', 'one', 1, 'nested'), ('ws-two', 'two', 1, '')");
  const cv = "cv-" + randomUUID();
  sqlite.prepare("INSERT INTO configuration_versions (id, workspace_id, actor, source, status, auto_queue_runs, speculative, grant_expires, created_at)" +
    " VALUES (?, 'ws-one', 'admin', 'tfe-api', 'pending', 1, 0, unixepoch()+3600, 1)").run(cv);
  const DB = { prepare(sql) { return { bind(...params) {
    const statement = sqlite.prepare(sql);
    return { async first() { return statement.get(...params) ?? null; }, async run() { return statement.run(...params); } };
  } }; } };
  const ARTIFACTS = { async get(key) { return key === "archive" ? { body: new Response("archive-bytes").body } : null; },
    async put() { return {}; } };
  return { sqlite, env: { DB, ARTIFACTS, RUNNER_TOKEN: "test" }, cv };
}

function request(cv, attributes = {}) {
  return new Request("https://fixture/api/tfe/v2/runs", { method: "POST", body: JSON.stringify({ data: {
    type: "runs", attributes, relationships: { "configuration-version": { data: { id: cv, type: "configuration-versions" } } },
  } }) });
}

test("a pending configuration cannot be claimed until its immutable archive is uploaded", async () => {
  const { sqlite, env, cv } = await fixture();
  const response = await admitConfiguredRun(request(cv), env, "ws-one", "bootstrap-admin");
  assert.equal(response.status, 201);
  const id = (await response.json()).data.id;
  assert.equal(await claimAttempt(env, "hosted", id, "queued"), null);
  sqlite.prepare("UPDATE configuration_versions SET status='uploaded', object_key='archive', size=13 WHERE id=?").run(cv);
  assert.throws(() => sqlite.prepare("UPDATE configuration_versions SET object_key='changed' WHERE id=?").run(cv), /immutable/);
  const claim = await claimAttempt(env, "hosted", id, "queued");
  assert.equal(assignment(claim.run, claim.token).workingDirectory, "nested");
  const artifact = await runnerArtifact(new Request("https://fixture/config"), env, claim.run, "config");
  assert.equal(await artifact.text(), "archive-bytes");
  sqlite.close();
});

test("admission checks workspace, explicit run options and current identity grants", async () => {
  const { sqlite, env, cv } = await fixture();
  await assert.rejects(admitConfiguredRun(request(cv), env, "ws-two", "bootstrap-admin"), { status: 409 });
  await assert.rejects(admitConfiguredRun(request(cv, { "save-plan": true, "plan-only": true }), env, "ws-one", "bootstrap-admin"), { status: 422 });
  const actor = "usr-" + "a".repeat(64);
  sqlite.prepare("INSERT INTO identity_principals (id, provider, subject) VALUES (?, 'fixture', 'subject')").run(actor);
  sqlite.prepare("INSERT INTO identity_tokens (token_hash, principal_id, expires_at) VALUES ('token-hash', ?, unixepoch()+3600)").run(actor);
  await assert.rejects(admitConfiguredRun(request(cv), env, "ws-one", actor, "token-hash"), { status: 409 });
  sqlite.prepare("INSERT INTO identity_grants VALUES (?, 'ws-one', 'run:plan')").run(actor);
  await assert.rejects(admitConfiguredRun(request(cv, { "is-destroy": true }), env, "ws-one", actor, "token-hash"), { status: 409 });
  assert.equal((await admitConfiguredRun(request(cv), env, "ws-one", actor, "token-hash")).status, 201);
  sqlite.close();
});

test("a no-change configured plan settles and releases the workspace", async () => {
  const { sqlite, env, cv } = await fixture();
  sqlite.prepare("UPDATE configuration_versions SET status='uploaded', object_key='archive', size=13 WHERE id=?").run(cv);
  const admitted = (await (await admitConfiguredRun(request(cv), env, "ws-one", "bootstrap-admin")).json()).data;
  const claim = await claimAttempt(env, "hosted", admitted.id, "queued");
  const plan = new Request("https://fixture/plan", { method: "PUT", headers: {
    "content-length": "4", "x-terrapod-plan-has-changes": "0",
  }, body: "plan" });
  assert.equal((await runnerArtifact(plan, env, claim.run, "plan")).status, 200);
  const row = sqlite.prepare("SELECT status, has_changes FROM managed_runs WHERE id=?").get(admitted.id);
  assert.equal(row.status, "applied");
  assert.equal(row.has_changes, 0);
  assert.equal(sqlite.prepare("SELECT lock_owner FROM workspaces WHERE id='ws-one'").get().lock_owner, null);
  sqlite.close();
});

test("a plan-only run with changes settles without applying", async () => {
  const { sqlite, env, cv } = await fixture();
  sqlite.prepare("UPDATE configuration_versions SET status='uploaded', object_key='archive', size=13 WHERE id=?").run(cv);
  const admitted = (await (await admitConfiguredRun(request(cv, { "plan-only": true }), env, "ws-one", "bootstrap-admin")).json()).data;
  const claim = await claimAttempt(env, "hosted", admitted.id, "queued");
  const plan = new Request("https://fixture/plan", { method: "PUT", headers: {
    "content-length": "4", "x-terrapod-plan-has-changes": "1",
  }, body: "plan" });
  assert.equal((await runnerArtifact(plan, env, claim.run, "plan")).status, 200);
  const row = sqlite.prepare("SELECT status, plan_only, has_changes FROM managed_runs WHERE id=?").get(admitted.id);
  assert.equal(row.status, "applied");
  assert.equal(row.plan_only, 1);
  assert.equal(row.has_changes, 1);
  assert.equal(await claimAttempt(env, "hosted", admitted.id, "apply_queued"), null);
  sqlite.close();
});

test("configured OpenTofu options are pinned in the runner assignment", async () => {
  const { sqlite, env, cv } = await fixture();
  sqlite.prepare("UPDATE configuration_versions SET status='uploaded', object_key='archive', size=13 WHERE id=?").run(cv);
  const attrs = { "is-destroy": true, refresh: false, "target-addrs": ["terraform_data.example"],
    "replace-addrs": ["terraform_data.other"] };
  const admitted = (await (await admitConfiguredRun(request(cv, attrs), env, "ws-one", "bootstrap-admin")).json()).data;
  const claim = await claimAttempt(env, "hosted", admitted.id, "queued");
  const lease = assignment(claim.run, claim.token);
  assert.equal(lease.isDestroy, true);
  assert.equal(lease.refresh, false);
  assert.deepEqual(lease.targets, ["terraform_data.example"]);
  assert.deepEqual(lease.replacements, ["terraform_data.other"]);
  sqlite.close();
});

test("saved plans acquire the workspace only when approved", async () => {
  const { sqlite, env, cv } = await fixture();
  sqlite.prepare("UPDATE configuration_versions SET status='uploaded', object_key='archive', size=13 WHERE id=?").run(cv);
  sqlite.exec("UPDATE workspaces SET lock_owner='manual' WHERE id='ws-one'");
  const admitted = (await (await admitConfiguredRun(request(cv, { "save-plan": true }), env, "ws-one", "bootstrap-admin")).json()).data;
  assert.equal(sqlite.prepare("SELECT lock_owner FROM workspaces WHERE id='ws-one'").get().lock_owner, "manual");
  const claim = await claimAttempt(env, "hosted", admitted.id, "queued");
  const result = await runnerArtifact(new Request("https://fixture/plan", { method: "PUT", headers: {
    "content-length": "4", "x-terrapod-plan-has-changes": "1",
  }, body: "plan" }), env, claim.run, "plan");
  const digest = (await result.json()).digest;
  const apply = () => new Request("https://fixture/apply", { method: "POST", body: JSON.stringify({ "plan-digest": digest }) });
  const planned = await runByID(env, admitted.id);
  await assert.rejects(changeRun(apply(), env, planned, "apply", "bootstrap-admin"), { status: 409 });
  sqlite.exec("UPDATE workspaces SET lock_owner=NULL WHERE id='ws-one'");
  await changeRun(apply(), env, planned, "apply", "bootstrap-admin");
  assert.equal(sqlite.prepare("SELECT lock_owner FROM workspaces WHERE id='ws-one'").get().lock_owner, "run:" + admitted.id);
  assert.equal((await runByID(env, admitted.id)).status, "apply_queued");
  sqlite.close();
});

test("automatic approval and claim recheck the original token and apply grant", async () => {
  const { sqlite, env, cv } = await fixture();
  sqlite.prepare("UPDATE configuration_versions SET status='uploaded', object_key='archive', size=13 WHERE id=?").run(cv);
  const actor = "usr-" + "b".repeat(64);
  sqlite.prepare("INSERT INTO identity_principals (id,provider,subject) VALUES (?,'fixture','auto')").run(actor);
  sqlite.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES ('auto-token',?,unixepoch()+3600)").run(actor);
  for (const capability of ["run:plan", "run:apply"]) sqlite.prepare("INSERT INTO identity_grants VALUES (?, 'ws-one', ?)").run(actor, capability);
  const admitted = (await (await admitConfiguredRun(request(cv, { "auto-apply": true }), env, "ws-one", actor, "auto-token")).json()).data;
  const claim = await claimAttempt(env, "hosted", admitted.id, "queued");
  const plan = new Request("https://fixture/plan", { method: "PUT", headers: {
    "content-length": "4", "x-terrapod-plan-has-changes": "1",
  }, body: "plan" });
  assert.equal((await runnerArtifact(plan, env, claim.run, "plan")).status, 200);
  assert.equal((await runByID(env, admitted.id)).status, "apply_queued");
  sqlite.prepare("UPDATE identity_tokens SET revoked_at=unixepoch() WHERE token_hash='auto-token'").run();
  assert.equal(await claimAttempt(env, "hosted", admitted.id, "apply_queued"), null);
  assert.equal((await runByID(env, admitted.id)).status, "apply_queued");
  sqlite.close();
});

test("manual approval token revocation prevents the apply claim", async () => {
  const { sqlite, env, cv } = await fixture();
  sqlite.prepare("UPDATE configuration_versions SET status='uploaded', object_key='archive', size=13 WHERE id=?").run(cv);
  const actor = "usr-" + "c".repeat(64);
  sqlite.prepare("INSERT INTO identity_principals (id,provider,subject) VALUES (?,'fixture','manual')").run(actor);
  sqlite.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES ('manual-token',?,unixepoch()+3600)").run(actor);
  for (const capability of ["run:plan", "run:apply"]) sqlite.prepare("INSERT INTO identity_grants VALUES (?, 'ws-one', ?)").run(actor, capability);
  const admitted = (await (await admitConfiguredRun(request(cv), env, "ws-one", actor, "manual-token")).json()).data;
  const claim = await claimAttempt(env, "hosted", admitted.id, "queued");
  const plan = new Request("https://fixture/plan", { method: "PUT", headers: {
    "content-length": "4", "x-terrapod-plan-has-changes": "1",
  }, body: "plan" });
  const digest = (await (await runnerArtifact(plan, env, claim.run, "plan")).json()).digest;
  await changeRun(new Request("https://fixture/apply", { method: "POST", body: JSON.stringify({ "plan-digest": digest }) }),
    env, await runByID(env, admitted.id), "apply", actor, "manual-token");
  sqlite.prepare("UPDATE identity_tokens SET revoked_at=unixepoch() WHERE token_hash='manual-token'").run();
  assert.equal(await claimAttempt(env, "hosted", admitted.id, "apply_queued"), null);
  sqlite.close();
});

test("deleted workspaces hide their runs and reject later claims", async () => {
  const { sqlite, env, cv } = await fixture();
  sqlite.prepare("UPDATE configuration_versions SET status='uploaded', object_key='archive', size=13 WHERE id=?").run(cv);
  const admitted = (await (await admitConfiguredRun(request(cv), env, "ws-one", "bootstrap-admin")).json()).data;
  sqlite.exec("UPDATE workspaces SET deleted_at=unixepoch(), deleted_by='admin' WHERE id='ws-one'");
  await assert.rejects(runByID(env, admitted.id), { status: 404 });
  assert.equal(await claimAttempt(env, "hosted", admitted.id, "queued"), null);
  sqlite.close();
});

test("VCS-linked plan admission retains configure override parameter ordering", async () => {
  const { sqlite, env, cv } = await fixture();
  env.CONFIGURE_ENABLED = "true";
  env.VCS_FIXTURE = {};
  env.VCS_FIXTURE_KEY = "fixture";
  sqlite.exec("INSERT INTO vcs_workspace_bindings (workspace_id, connection_id, repository, repo_url, revision) VALUES ('ws-one', 'vcs-test', 'owner/repo', 'https://example.test/owner/repo', 'revision')");
  const response = await admitConfiguredRun(request(cv, { "plan-only": true, "configure-after-apply": false }), env, "ws-one", "bootstrap-admin");
  assert.equal(response.status, 201);
  const row = sqlite.prepare("SELECT plan_only, configure_after_apply FROM managed_runs WHERE id=?").get((await response.json()).data.id);
  assert.equal(row.plan_only, 1);
  assert.equal(row.configure_after_apply, 0);
  sqlite.close();
});

import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

test("saved-plan migration preserves pre-existing queued runs and old-style inserts", async () => {
  const db = new DatabaseSync(":memory:");
  const before = ["0001_control.sql", "0002_managed_runs.sql", "0003_secret_versions.sql", "0004_runner_pools.sql",
    "0005_workspace_list_revision.sql", "0006_workspace_lock_metadata.sql", "0007_configuration_versions.sql",
    "0008_listener_enrollment.sql", "0009_workspace_state.sql", "0010_identity.sql", "0011_tfe_runs.sql",
    "0012_configured_runs.sql", "0013_run_attempt_logs.sql", "0014_run_pool_eligibility.sql", "0015_configuration_identity_fence.sql"];
  for (const name of before) db.exec(await readFile("migrations/" + name, "utf8"));
  db.exec("INSERT INTO workspaces (id, name, created_at) VALUES ('ws-before','before',1), ('ws-old','old',1), ('ws-new','new',1)");
  const oldInsert = "INSERT INTO managed_runs (id, workspace_id, actor, status, created_at, updated_at) VALUES (?, ?, 'admin', 'queued', 1, 1)";
  db.prepare(oldInsert).run("run-before", "ws-before");
  assert.equal(db.prepare("SELECT lock_owner FROM workspaces WHERE id='ws-before'").get().lock_owner, "run:run-before");
  db.exec(await readFile("migrations/0016_saved_plans.sql", "utf8"));
  assert.equal(db.prepare("SELECT save_plan FROM managed_runs WHERE id='run-before'").get().save_plan, 0);
  assert.equal(db.prepare("SELECT lock_owner FROM workspaces WHERE id='ws-before'").get().lock_owner, "run:run-before");
  db.prepare(oldInsert).run("run-old", "ws-old");
  assert.equal(db.prepare("SELECT lock_owner FROM workspaces WHERE id='ws-old'").get().lock_owner, "run:run-old");
  db.exec("INSERT INTO managed_runs (id,workspace_id,actor,status,created_at,updated_at,save_plan) VALUES ('run-new','ws-new','admin','queued',1,1,1)");
  assert.equal(db.prepare("SELECT lock_owner FROM workspaces WHERE id='ws-new'").get().lock_owner, null);
  db.close();
});

test("primary 0004 data survives every later migration with locks and state intact", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  const migrations = (await readdir("migrations")).filter(name => /^\d{4}_.+\.sql$/.test(name)).sort();
  for (const name of migrations.filter(name => name <= "0004_runner_pools.sql")) {
    db.exec(await readFile("migrations/" + name, "utf8"));
  }
  db.exec(`
    INSERT INTO workspaces (id,name,execution_mode,created_at) VALUES
      ('ws-history','history','remote',1), ('ws-diverged','diverged','remote',1);
    INSERT INTO workspace_tokens (hash,workspace_id,principal) VALUES ('hash','ws-history','user');
    INSERT INTO state_versions (id,workspace_id,actor,fence,serial,lineage,md5,grant_expires,created_at)
      VALUES ('sv-old','ws-history','user',0,1,'lineage','md5',100,1),
             ('sv-current','ws-history','user',0,2,'lineage','md5',100,1);
    UPDATE state_versions SET committed_at=2,upload_id='upload-old',object_key='state/old',plain_size=11,sha256='old-digest' WHERE id='sv-old';
    UPDATE state_versions SET committed_at=3,upload_id='upload-current',object_key='state/current',plain_size=12,sha256='current-digest' WHERE id='sv-current';
    INSERT INTO transfers (id,version_id,wrapped_key,expires_at) VALUES ('upload-current','sv-current','wrapped',100);
    INSERT INTO secret_versions (id,workspace_id,name,created_at) VALUES ('secret','ws-history','fixture',1);
    INSERT INTO managed_runs (id,workspace_id,actor,status,base_version,created_at,updated_at,secret_version,runner_policy)
      VALUES ('run-planned','ws-history','user','queued','sv-current',1,1,'secret','either'),
             ('run-diverged','ws-diverged','user','queued',NULL,1,1,NULL,'hosted');
    UPDATE managed_runs SET status='planning',lease_owner='listener',lease_nonce='nonce',lease_hash='lease-hash',lease_expires=99 WHERE id='run-planned';
    UPDATE managed_runs SET status='planned',plan_digest='plan-digest' WHERE id='run-planned';
    UPDATE managed_runs SET status='state_diverged' WHERE id='run-diverged';
    INSERT INTO secret_access (run_id,secret_version,accessed_at) VALUES ('run-planned','secret',4);
    INSERT INTO private_listeners (id,namespace,fingerprint,public_key,expires_at,heartbeat_at,capacity,active_runs)
      VALUES ('listener','private','fingerprint','public-key',99,2,1,0);
    INSERT INTO listener_nonces (listener_id,nonce,expires_at) VALUES ('listener','used-nonce',90);
  `);
  const tables = ["workspaces", "workspace_tokens", "state_versions", "transfers", "audit", "outbox",
    "managed_runs", "run_attempts", "secret_versions", "secret_access", "private_listeners", "listener_nonces"];
  const oldRows = Object.fromEntries(tables.map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
  for (const name of migrations.filter(name => name > "0004_runner_pools.sql")) {
    db.exec(await readFile("migrations/" + name, "utf8"));
  }
  for (const table of tables) {
    const newRows = db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
    assert.equal(newRows.length, oldRows[table].length, `${table} row count`);
    for (let i = 0; i < newRows.length; i++) {
      for (const [column, value] of Object.entries(oldRows[table][i])) {
        assert.equal(newRows[i][column], value, `${table}[${i}].${column}`);
      }
    }
  }
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  const ws = db.prepare("SELECT latest_version,lock_owner,state_diverged FROM workspaces WHERE id='ws-history'").get();
  assert.equal(ws.latest_version, "sv-current");
  assert.equal(ws.lock_owner, "run:run-planned");
  assert.equal(ws.state_diverged, 0);
  assert.equal(db.prepare("SELECT state_diverged FROM workspaces WHERE id='ws-diverged'").get().state_diverged, 1);
  assert.equal(db.prepare("SELECT save_plan FROM managed_runs WHERE id='run-planned'").get().save_plan, 0);
  db.exec("INSERT INTO workspaces (id,name,created_at) VALUES ('ws-post','post',1)");
  assert.equal(db.prepare("SELECT engine_version FROM workspaces WHERE id='ws-post'").get().engine_version, "latest");
  db.exec("INSERT INTO workspaces (id,name,execution_mode,engine_version,created_at) VALUES ('ws-pinned','pinned','local','1.12.4',1)");
  assert.throws(() => db.exec("UPDATE workspaces SET execution_mode='remote' WHERE id='ws-pinned'"), /CHECK constraint failed/);
  db.exec("UPDATE workspaces SET execution_mode='remote', engine_version='latest' WHERE id='ws-pinned'");
  db.exec("INSERT INTO managed_runs (id,workspace_id,actor,status,created_at,updated_at) VALUES ('run-post','ws-post','user','queued',1,1)");
  assert.equal(db.prepare("SELECT lock_owner FROM workspaces WHERE id='ws-post'").get().lock_owner, "run:run-post");
  db.close();
});

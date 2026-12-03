import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { legacyTables, validateLegacyTables, createFenceStatements, removeCloneFenceStatements } from "../deploy/legacy-d1-fence.mjs";

test("old database remains write-fenced after an offline clone is migrated", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tp-fence-"));
  const old = new DatabaseSync(join(dir, "old.db"));
  let next;
  try {
    old.exec("PRAGMA foreign_keys=ON");
    const migrations = (await readdir("migrations")).filter(name => /^\d{4}_.+\.sql$/.test(name)).sort();
    for (const name of migrations.filter(name => name <= "0004_runner_pools.sql")) old.exec(await readFile("migrations/" + name, "utf8"));
    old.exec(`
      INSERT INTO workspaces (id,name,created_at) VALUES ('ws-old','old',1);
      INSERT INTO workspace_tokens VALUES ('hash','ws-old','actor');
      INSERT INTO state_versions (id,workspace_id,actor,fence,serial,lineage,md5,grant_expires,created_at)
        VALUES ('sv-old','ws-old','actor',0,1,'lineage','md5',100,1);
      UPDATE state_versions SET committed_at=2,upload_id='upload',object_key='old-key',plain_size=1,sha256='sha' WHERE id='sv-old';
      INSERT INTO transfers VALUES ('upload','sv-old','wrapped',100,NULL);
      INSERT INTO secret_versions VALUES ('secret','ws-old','fixture',1);
      INSERT INTO managed_runs (id,workspace_id,actor,status,created_at,updated_at,secret_version) VALUES ('run-old','ws-old','actor','queued',1,1,'secret');
      UPDATE managed_runs SET status='planning',lease_nonce='nonce',lease_owner='owner' WHERE id='run-old';
      UPDATE managed_runs SET status='planned' WHERE id='run-old';
      INSERT INTO secret_access VALUES ('run-old','secret',2);
      INSERT INTO private_listeners (id,namespace,fingerprint,public_key,expires_at) VALUES ('listener','ns','fingerprint','key',99);
      INSERT INTO listener_nonces VALUES ('listener','nonce',99);
    `);
    const tables = old.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name);
    validateLegacyTables(tables);
    assert.throws(() => validateLegacyTables([...tables, "unexpected"]), /Unexpected primary schema/);
    const schemaQuery = "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE type IN ('table','trigger','index') AND name NOT LIKE 'sqlite_%' ORDER BY type,name";
    const schemaBefore = old.prepare(schemaQuery).all();
    const dataBefore = Object.fromEntries(legacyTables.map(table => [table, old.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all()]));
    const before = old.prepare("SELECT latest_version,lock_owner,fence FROM workspaces WHERE id='ws-old'").get();
    old.exec("BEGIN IMMEDIATE");
    for (const sql of createFenceStatements()) old.exec(sql);
    old.exec("COMMIT");
    assert.equal(old.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name LIKE 'tp_cutover_%'").get().n, 36);
    for (const table of legacyTables) {
      assert.throws(() => old.exec(`INSERT INTO "${table}" DEFAULT VALUES`), /primary cutover write fence/, `${table} insert`);
      assert.throws(() => old.exec(`UPDATE "${table}" SET rowid=rowid`), /primary cutover write fence/, `${table} update`);
      assert.throws(() => old.exec(`DELETE FROM "${table}"`), /primary cutover write fence/, `${table} delete`);
    }
    const clone = join(dir, "new.db");
    old.exec("VACUUM INTO '" + clone.replaceAll("'", "''") + "'");
    next = new DatabaseSync(clone);
    next.exec("PRAGMA foreign_keys=ON");
    for (const sql of removeCloneFenceStatements()) next.exec(sql);
    assert.deepEqual(next.prepare(schemaQuery).all(), schemaBefore);
    for (const name of migrations.filter(name => name > "0004_runner_pools.sql")) next.exec(await readFile("migrations/" + name, "utf8"));
    for (const table of legacyTables) {
      const rows = next.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all();
      assert.equal(rows.length, dataBefore[table].length, `${table} rows`);
      for (let i = 0; i < rows.length; i++) for (const [column, value] of Object.entries(dataBefore[table][i])) {
        assert.equal(rows[i][column], value, `${table}[${i}].${column}`);
      }
    }
    assert.deepEqual(next.prepare("SELECT latest_version,lock_owner,fence FROM workspaces WHERE id='ws-old'").get(), before);
    next.exec("INSERT INTO workspaces (id,name,created_at) VALUES ('ws-new','new',1)");
    assert.throws(() => old.exec("UPDATE workspaces SET name='late-old-writer' WHERE id='ws-old'"), /primary cutover write fence/);
    assert.equal(next.prepare("SELECT count(*) AS n FROM workspaces WHERE id='ws-new'").get().n, 1);
    // Pointing back to the source after target writes would discard them.
    assert.equal(old.prepare("SELECT count(*) AS n FROM workspaces WHERE id='ws-new'").get().n, 0);
    assert.equal(old.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name LIKE 'tp_cutover_%'").get().n, 36);
    assert.deepEqual(next.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    next?.close(); old.close(); await rm(dir, { recursive: true, force: true });
  }
});

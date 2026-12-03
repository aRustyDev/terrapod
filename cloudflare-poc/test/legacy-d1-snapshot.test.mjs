import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { assertLegacyRowsEqual, legacyColumns, legacySnapshot } from "../deploy/legacy-d1-snapshot.mjs";

test("legacy fingerprints page all rows and preserve SQLite types across an upgrade", async () => {
  const source = new DatabaseSync(":memory:"), target = new DatabaseSync(":memory:");
  try {
    for (const db of [source, target]) {
      db.exec("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT, applied_at TEXT)");
      for (const name of ["0001_control.sql", "0002_managed_runs.sql", "0003_secret_versions.sql", "0004_runner_pools.sql"]) {
        db.exec(await readFile(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
        db.prepare("INSERT INTO d1_migrations (name,applied_at) VALUES (?,?)").run(name, "fixed");
      }
      const insert = db.prepare("INSERT INTO workspaces (id,name,created_at) VALUES (?,?,?)");
      for (let i=0; i<225; i++) insert.run(`ws-${i}`, `workspace-${i}`, BigInt("9007199254740993"));
      db.prepare("INSERT INTO workspace_tokens VALUES (?,?,?)").run("hash", "ws-0", Buffer.from([0,255,59]));
      db.prepare("UPDATE workspaces SET name=? WHERE id=?").run("carriage\r\nreturn", "ws-1");
    }
    const databases = {source, target};
    const query = async (id, sql, params) => databases[id].prepare(sql).all(...params);
    const before = await legacySnapshot(query, "source");
    const copied = await legacySnapshot(query, "target");
    assert.equal(before.schema, copied.schema);
    assert.equal(before.tables.workspaces.count, 225);
    assertLegacyRowsEqual(before, copied);
    const migrations = (await readdir(new URL("../migrations/", import.meta.url)))
      .filter(name => /^\d{4}_.+\.sql$/.test(name) && name.slice(0, 4) > "0004").sort();
    for (const name of migrations) target.exec(await readFile(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
    for (const name of migrations) target.prepare("INSERT INTO d1_migrations (name,applied_at) VALUES (?,?)").run(name, "later");
    await assert.rejects(async () => assertLegacyRowsEqual(before, await legacySnapshot(query, "target", legacyColumns(before))), /d1_migrations differs/);
    const upgraded = await legacySnapshot(query, "target", legacyColumns(before), { migrationPrefixCount: before.tables.d1_migrations.count });
    assertLegacyRowsEqual(before, upgraded);
    target.prepare("UPDATE d1_migrations SET applied_at='changed' WHERE id=1").run();
    await assert.rejects(async () => assertLegacyRowsEqual(before, await legacySnapshot(query, "target", legacyColumns(before), { migrationPrefixCount: before.tables.d1_migrations.count })), /d1_migrations differs/);
    target.prepare("UPDATE d1_migrations SET applied_at='fixed' WHERE id=1").run();
    target.prepare("UPDATE workspaces SET created_at=? WHERE id=?").run(BigInt("9007199254740994"), "ws-0");
    await assert.rejects(async () => assertLegacyRowsEqual(before, await legacySnapshot(query, "target", legacyColumns(before), { migrationPrefixCount: before.tables.d1_migrations.count })), /workspaces differs/);
    target.prepare("UPDATE workspaces SET created_at=? WHERE id=?").run(1.5, "ws-0");
    await assert.rejects(legacySnapshot(query, "target", legacyColumns(before)), /REAL values/);
  } finally { source.close(); target.close(); }
});

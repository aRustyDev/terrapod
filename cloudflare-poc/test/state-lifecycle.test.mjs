import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { build } from "esbuild";

const result = await build({ entryPoints: ["src/state-lifecycle.ts"], bundle: true,
  format: "esm", platform: "node", write: false });
const moduleURL = "data:text/javascript;base64," + Buffer.from(result.outputFiles[0].text).toString("base64");
const { deleteHistoricalState, reapDeletedStates } = await import(moduleURL);

async function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  for (const name of ["0001_control.sql", "0002_managed_runs.sql", "0009_workspace_state.sql", "0018_deleted_workspaces.sql"]) {
    sqlite.exec(await readFile("migrations/" + name, "utf8"));
  }
  sqlite.exec("INSERT INTO workspaces (id, name, created_at) VALUES ('ws-test', 'test', 1)");
  sqlite.exec("INSERT INTO state_versions (id, workspace_id, actor, fence, serial, lineage, md5, grant_expires, created_at)" +
    " VALUES ('sv-old', 'ws-test', 'actor', 0, 1, 'lineage', 'digest', 0, 1)," +
    " ('sv-new', 'ws-test', 'actor', 0, 2, 'lineage', 'digest', 0, 1)," +
    " ('sv-pending', 'ws-test', 'actor', 0, 3, 'lineage', 'digest', 9999999999, 1)");
  sqlite.exec("UPDATE state_versions SET committed_at=1, object_key=id WHERE id IN ('sv-old', 'sv-new')");
  const DB = { async batch(statements) {
    sqlite.exec("BEGIN");
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      sqlite.exec("COMMIT");
      return results;
    } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
  }, prepare(sql) {
    return { bind(...params) {
      const statement = sqlite.prepare(sql);
      return { async first() { return statement.get(...params) ?? null; },
        async all() { return { results: statement.all(...params) }; },
        async run() { return statement.run(...params); } };
    }, async all() { return { results: sqlite.prepare(sql).all() }; } };
  } };
  const removed = [];
  const STATE = { async delete(key) { removed.push(key); } };
  return { sqlite, env: { DB, STATE }, removed };
}

test("state deletion preserves current state and records a durable deletion", async () => {
  const { sqlite, env, removed } = await fixture();
  await assert.rejects(deleteHistoricalState(env, "sv-new", "ws-test", "admin"), { status: 409 });
  await assert.rejects(deleteHistoricalState(env, "sv-pending", "ws-test", "admin"), { status: 409 });
  assert.equal((await deleteHistoricalState(env, "sv-old", "ws-test", "admin")).status, 204);
  assert.equal(sqlite.prepare("SELECT action FROM audit WHERE id='sv-old:delete'").get().action, "state.delete");
  await assert.rejects(deleteHistoricalState(env, "sv-old", "ws-test", "admin"), { status: 404 });
  await reapDeletedStates(env);
  assert.deepEqual(removed, ["sv-old"]);
  assert.ok(sqlite.prepare("SELECT deletion_cleaned_at FROM state_versions WHERE id='sv-old'").get().deletion_cleaned_at);
  sqlite.close();
});

test("state deletion cannot remove a baseline used by an active run", async () => {
  const { sqlite, env } = await fixture();
  sqlite.exec("INSERT INTO managed_runs (id, workspace_id, actor, base_version, status, created_at, updated_at)" +
    " VALUES ('run-1', 'ws-test', 'admin', 'sv-old', 'queued', 1, 1)");
  await assert.rejects(deleteHistoricalState(env, "sv-old", "ws-test", "admin"), { status: 409 });
  assert.equal(sqlite.prepare("SELECT deleted_at FROM state_versions WHERE id='sv-old'").get().deleted_at, null);
  sqlite.close();
});

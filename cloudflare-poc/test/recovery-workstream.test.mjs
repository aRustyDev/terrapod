import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFile, readdir } from "node:fs/promises";
import { installJournal, initializeFollower, readJournal, replayJournal, followerStatus, sealFollower } from "../recovery/warm.mjs";
import { installFence, assertFenced, closeWriter, initializeAuthority, promote } from "../recovery/fence.mjs";
import { digestBytes, measureRecovery } from "../recovery/receipts.mjs";

function fixtureDB() {
  const sqlite = new DatabaseSync(":memory:");
  function prepare(sql, values = []) {
    return {
      bind: (...values) => prepare(sql, values),
      first: async () => sqlite.prepare(sql).get(...values) ?? null,
      all: async () => ({ results: sqlite.prepare(sql).all(...values) }),
      run: () => sqlite.prepare(sql).run(...values),
    };
  }
  return { sqlite, db: { prepare, async batch(commands) {
    sqlite.exec("BEGIN");
    try {
      const results = commands.map(command => command.run());
      sqlite.exec("COMMIT");
      return results;
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  } } };
}

async function seed(sqlite) {
  const dir = new URL("../migrations/", import.meta.url);
  for (const name of (await readdir(dir)).filter(name => name.endsWith(".sql")).sort()) {
    sqlite.exec(await readFile(new URL(name, dir), "utf8"));
  }
  sqlite.exec("INSERT INTO workspaces(id,name,created_at,execution_mode) VALUES ('ws-example','sandbox',1,'local')");
}

test("a contiguous, verified follower and a durable old-writer fence precede promotion", async t => {
  const source = fixtureDB();
  const target = fixtureDB();
  const authority = fixtureDB();
  t.after(() => { for (const fixture of [source, target, authority]) fixture.sqlite.close(); });
  await seed(source.sqlite);
  await seed(target.sqlite);
  await installJournal(source.db);
  await initializeFollower(target.db, 0);
  await installFence(source.db, "source-01", true);
  await initializeAuthority(authority.db, "source-01");
  const sha = digestBytes("synthetic bytes");
  source.sqlite.exec(
    "INSERT INTO workspace_tokens VALUES ('hash','ws-example','fixture-writer');" +
    "UPDATE workspaces SET fence=1,lock_owner='fixture-writer',lock_id='lock' WHERE id='ws-example';" +
    "INSERT INTO state_versions (id,workspace_id,actor,fence,serial,lineage,md5,grant_expires,created_at) " +
    "VALUES ('sv-sample','ws-example','fixture-writer',1,1,'lineage','md5',99,1);" +
    "INSERT INTO transfers (id,version_id,wrapped_key,expires_at) VALUES ('upl-sample','sv-sample','synthetic-wrap',99);",
  );
  source.sqlite.prepare("UPDATE state_versions SET committed_at=2,upload_id='upl-sample',object_key='test/key',plain_size=15,sha256=? WHERE id='sv-sample'")
    .run(sha);
  source.sqlite.exec("UPDATE workspaces SET lock_owner=NULL,lock_id=NULL WHERE id='ws-example'; DELETE FROM workspace_tokens WHERE hash='hash';");

  const journal = await readJournal(source.db, 0);
  assert.deepEqual(journal.map(row => row.kind), ["token", "lock", "commit", "lock", "revoke"]);
  const targetObjects = new Map();
  const copy = async (row, transfer) => {
    assert.equal(transfer.wrapped_key, "synthetic-wrap");
    assert.equal(row.sha256, sha);
    targetObjects.set(row.object_key, "synthetic bytes");
  };
  await assert.rejects(replayJournal(target.db, journal.slice(1), copy), /discontinuous/);
  await assert.rejects(replayJournal(target.db, journal, async () => { throw new Error("Missing key"); }), /Missing key/);
  assert.equal((await followerStatus(target.db)).sequence, 2);
  await replayJournal(target.db, journal, copy);
  await replayJournal(target.db, journal, copy);
  assert.equal(target.sqlite.prepare("SELECT count(*) n FROM workspace_tokens").get().n, 0);
  assert.equal(target.sqlite.prepare("SELECT latest_version FROM workspaces").get().latest_version, "sv-sample");
  await sealFollower(target.db, 5);
  await installFence(target.db, "target-01", false);
  await assertFenced(target.db, "target-01");
  assert.throws(() => target.sqlite.exec("UPDATE workspaces SET name='unexpected'"), /fenced/);
  const promotion = {
    authority: authority.db, source: source.db, target: target.db, sourceNode: "source-01", targetNode: "target-01",
    operation: "operation-01", sequence: 5, verify: async () => assert.equal(digestBytes(targetObjects.get("test/key")), sha),
  };
  await assert.rejects(promote(promotion), /not fenced/);
  await closeWriter(source.db, "source-01");
  await assert.rejects(promote({ ...promotion, verify: async () => { throw new Error("Corrupt object"); } }), /Corrupt object/);
  const attempts = await Promise.allSettled([promote(promotion), promote({ ...promotion, operation: "operation-02" })]);
  const winner = attempts.findIndex(result => result.status === "fulfilled");
  assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
  const completed = { ...promotion, operation: "operation-0" + (winner + 1) };
  assert.equal(await promote(completed), 2);
  await assert.rejects(promote({ ...completed, sequence: 6 }), /selected checkpoint/);
  await assert.rejects(promote({ ...promotion, operation: "operation-03" }), /authority already changed/);
  assert.throws(() => source.sqlite.exec("UPDATE state_versions SET serial=2"), /fenced/);
  target.sqlite.exec("UPDATE workspaces SET name='after-promotion'");
});

test("recovery timing uses pre-fault acknowledgement and post-fault independent readback", () => {
  const digest = digestBytes("synthetic");
  assert.deepEqual(measureRecovery({ faultAt: 10_000, recoverableAtFault: 3, receipts: [
    { side: "source", outcome: "acknowledged", operationId: "before", sequence: 3,
      committedAt: 1000, acknowledgedAt: 2000, observedAt: 3000, digest },
    { side: "source", outcome: "acknowledged", operationId: "lost", sequence: 4,
      committedAt: 8000, acknowledgedAt: 9000, observedAt: 9500, digest },
    { side: "target", outcome: "acknowledged", operationId: "after", sequence: 4,
      committedAt: 11_000, acknowledgedAt: 12_000, observedAt: 13_000, digest },
  ] }), {
    rpoMs: 8000, rtoMs: 3000, rpoStatus: "pass", rtoStatus: "pass",
    missingAcknowledged: ["lost"], missingReconciled: [],
  });
});

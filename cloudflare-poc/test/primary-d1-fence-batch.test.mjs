import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { createFenceStatements, legacyTables } from "../deploy/legacy-d1-fence.mjs";

test("D1 atomic batch installs all old-writer fences or none", async () => {
  const worker = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: "fence-test",
    modules: [{ type: "ESModule", path: "worker.mjs", contents: "export default {fetch(){return new Response('ok')}}" }],
    compatibilityDate: "2026-11-18", d1Databases: { DB: "legacy" },
  }] }));
  try {
    await worker.ready;
    const db = await worker.getD1Database("DB");
    for (const name of (await readdir("migrations")).filter(n => /^000[1-4]_.*\.sql$/.test(n)).sort()) {
      const schema = await readFile("migrations/" + name, "utf8");
      for (const statement of schema.trim().split(/\n(?=CREATE|ALTER|DROP)/)) await db.prepare(statement.trim()).run();
    }
    await db.prepare("INSERT INTO workspaces (id,name,created_at) VALUES ('ws-old','old',1)").run();
    const count = async () => (await db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name LIKE 'tp_cutover_%'").first()).n;
    const fence = createFenceStatements();
    assert.equal(fence.length, legacyTables.length * 3);
    // Failure after DDL must leave no partially installed fence.
    await assert.rejects(db.batch([...fence.map(sql => db.prepare(sql)), db.prepare("INSERT INTO missing_table VALUES (1)")]));
    assert.equal(await count(), 0);
    await db.batch(fence.map(sql => db.prepare(sql)));
    assert.equal(await count(), fence.length);
    await assert.rejects(db.prepare("UPDATE workspaces SET name='late' WHERE id='ws-old'").run(), /primary cutover write fence/);
    assert.equal((await db.prepare("SELECT name FROM workspaces WHERE id='ws-old'").first()).name, "old");
  } finally { await worker.dispose(); }
});

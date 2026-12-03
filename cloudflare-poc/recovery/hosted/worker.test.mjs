import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { drill } from "./worker.mjs";
globalThis.crypto ??= webcrypto;
class Database {
  rows = new Map();
  prepare(sql) { const db = this; let args = []; return {
    bind(...values) { args = values; return this; },
    async run() {
      if (sql.startsWith("CREATE")) return { meta: { changes: 0 } };
      if (sql.startsWith("INSERT")) { db.rows.set(args[0], { generation: sql.includes("2,1") ? 2 : 1, writable: 1, digest: args[1] }); return { meta: { changes: 1 } }; }
      const row = db.rows.get(args[0]);
      if (!row || row.generation !== 1 || row.writable !== 1) return { meta: { changes: 0 } };
      if (sql.includes("writable=0")) row.writable = 0; else row.digest = "stale";
      return { meta: { changes: 1 } };
    },
    async first() { return db.rows.get(args[0]); },
  }; }
}
class Objects {
  values = new Map();
  async put(key, value) { this.values.set(key, value instanceof Uint8Array ? value.slice() : new Uint8Array(await new Response(value).arrayBuffer())); }
  async get(key) { const value = this.values.get(key); return value && { body: new Response(value).body, arrayBuffer: async () => value.slice().buffer }; }
  async delete(keys) { keys.forEach(key => this.values.delete(key)); }
}
test("fences a stale writer and verifies the copied object before promotion", async () => {
  const env = { SOURCE: new Database(), TARGET: new Database(), OBJECTS: new Objects() };
  assert.deepEqual(await drill(env), { sourceGeneration: 1, sourceWritable: 0, targetGeneration: 2, targetWritable: 1, digestMatched: true, staleWriteChanges: 0 });
  assert.equal(env.OBJECTS.values.size, 0);
});
test("refuses promotion when the copied object is corrupted", async () => {
  const objects = new Objects(), original = objects.put.bind(objects);
  objects.put = async (key, value) => original(key, key.startsWith("recovery/") ? new TextEncoder().encode("corrupt") : value);
  const target = new Database();
  await assert.rejects(drill({ SOURCE: new Database(), TARGET: target, OBJECTS: objects }), /digest mismatch/);
  assert.equal(target.rows.size, 0);
});

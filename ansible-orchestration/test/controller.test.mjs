import { readFile, readdir } from "node:fs/promises";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { test } from "node:test";
import { client, fixtureCredentials, manualSmoke } from "./smoke.mjs";

export async function worker(t, settings = {}) {
  const code = await build({ entryPoints: ["src/worker.ts"], bundle: true, platform: "node", format: "esm", write: false });
  const credentials = settings.credentials ?? fixtureCredentials();
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: "127.0.0.1", workers: [{
      name: "fixture", modules: [{ type: "ESModule", path: "worker.mjs", contents: code.outputFiles[0].text }],
      compatibilityDate: "2026-11-18", compatibilityFlags: ["nodejs_compat"],
      d1Databases: { DB: "ansible-db" }, r2Buckets: { ARTIFACTS: "fixture-artifacts" },
      bindings: { FIXTURE_CREDENTIALS: JSON.stringify(credentials) },
    }],
    ...(settings.persist ? { d1Persist: settings.persist } : {}),
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  if (!settings.reuse) {
    for (const name of (await readdir("migrations")).sort()) {
      const sql = await readFile("migrations/" + name, "utf8");
      await db.batch(sql.split(";").filter(statement => statement.trim()).map(statement => db.prepare(statement)));
    }
    await db.prepare(await readFile("test/fixture-grants.sql", "utf8")).run();
  }
  return { call: client((path, options) => mf.dispatchFetch("http://localhost" + path, options), credentials), db, mf, credentials };
}

test("manual job admission, pinned launch, workspace and pool scopes, and duplicate runner delivery", async t => {
  const { call } = await worker(t);
  await manualSmoke(call);
});

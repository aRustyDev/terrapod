import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

let pool, origin, db, bucket;
before(async () => {
  const result = await build({
    stdin: { resolveDir: process.cwd(), sourcefile: "configuration-test-worker.ts", contents: `
      import { createConfigurationVersion, getConfigurationVersion, readConfigurationVersion, uploadConfigurationVersion } from "./src/configuration-versions";
      export default { async fetch(request, env) {
        const url = new URL(request.url);
        try {
          if (url.pathname === "/create") return createConfigurationVersion(request, env, "ws-test", "fixture");
          const parts = url.pathname.split("/");
          const id = parts[parts.length - 2] === "configuration-versions" ? parts[parts.length - 1] : parts[parts.length - 2];
          if (request.method === "PUT") return uploadConfigurationVersion(request, env, id);
          return readConfigurationVersion(request, env, await getConfigurationVersion(env, id));
        } catch (error) { return new Response(error.message, { status: error.status || 500 }); }
      } };
    ` }, bundle: true, format: "esm", platform: "node", write: false,
  });
  pool = new Miniflare(convertV4MiniflareOptions({
    host: "127.0.0.1", modules: [{ type: "ESModule", path: "worker.mjs", contents: result.outputFiles[0].text }],
    compatibilityDate: "2026-11-18", compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "config-test" }, r2Buckets: { ARTIFACTS: "config-test" },
    bindings: { GRANT_SIGNING_KEY: "a".repeat(32) },
  }));
  origin = (await pool.ready).origin;
  db = await pool.getD1Database("DB");
  bucket = await pool.getR2Bucket("ARTIFACTS");
  for (const file of ["0001_control.sql", "0002_managed_runs.sql", "0007_configuration_versions.sql", "0010_identity.sql", "0015_configuration_identity_fence.sql", "0018_deleted_workspaces.sql"]) {
    const schema = await readFile("migrations/" + file, "utf8");
    for (const statement of schema.trim().split(/\n(?=CREATE|ALTER|DROP)/)) await db.prepare(statement.trim()).run();
  }
  await db.prepare("INSERT INTO workspaces (id, name, created_at) VALUES ('ws-test', 'test', 1)").run();
});
after(async () => { await pool?.dispose(); });

test("stream a signed unauthenticated configuration upload into R2", async () => {
  const created = await fetch(origin + "/create", { method: "POST", body: JSON.stringify({ data: {} }) });
  assert.equal(created.status, 201);
  const version = (await created.json()).data;
  const upload = await fetch(version.attributes["upload-url"], { method: "PUT", body: "fixture-archive" });
  assert.equal(upload.status, 200, await upload.text());
  const row = await db.prepare("SELECT object_key, size, status FROM configuration_versions WHERE id=?").bind(version.id).first();
  assert.equal(row.status, "uploaded");
  assert.equal(row.size, 15);
  assert.equal(await (await bucket.get(row.object_key)).text(), "fixture-archive");
});

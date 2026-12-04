import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

test("isolated staging fixture admits work, fences a competing claim, and serves a private artifact", async t => {
  const poolToken = randomBytes(32).toString("hex");
  const operatorToken = randomBytes(32).toString("hex");
  const bundle = await build({
    entryPoints: [fileURLToPath(new URL("../src/configure-staging.ts", import.meta.url))],
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
  });
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: bundle.outputFiles[0].text,
    compatibilityDate: "2026-11-25",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "db" },
    r2Buckets: { ARTIFACTS: "configure" },
    bindings: {
      CONFIGURE_POOL_ID: "staging-private",
      CONFIGURE_POOL_TOKEN: poolToken,
      CONFIGURE_STAGING_TOKEN: operatorToken,
    },
  }));
  t.after(() => mf.dispose());
  const origin = (await mf.ready).origin;
  const db = await mf.getD1Database("DB");
  const migrations = new URL("../migrations/", import.meta.url);
  for (const filename of (await readdir(migrations)).filter(file => file.endsWith(".sql")).sort()) {
    const sql = await readFile(new URL(filename, migrations), "utf8");
    for (const statement of sql.trim().split(/\n(?=CREATE|DROP|ALTER|INSERT|UPDATE|DELETE|PRAGMA)/)) {
      await db.prepare(statement.trim()).run();
    }
  }
  const client = (path, token, init = {}) => fetch(origin + path, {
    ...init,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...init.headers },
  });
  const create = () => client("/api/v1/fixture/workspaces", operatorToken, { method: "POST" });
  const workspace = await create();
  assert.equal(workspace.status, 201);
  const base = `/api/v1/fixture/workspaces/${(await workspace.json()).id}`;
  const archive = Buffer.from("isolated-stage-contract-fixture");
  const archiveSha256 = createHash("sha256").update(archive).digest("hex");
  assert.equal((await client(`${base}/archives/${archiveSha256}`, operatorToken, {
    method: "PUT", body: archive,
  })).status, 204);
  const launch = await client(`${base}/runs`, operatorToken, {
    method: "POST",
    body: JSON.stringify({ spec: {
      archiveSha256, imageDigest: "sha256:" + "a".repeat(64), configDirectory: "",
      playbook: "site.yml", inventoryPaths: ["hosts.yml"], declaredInventory: {},
      dynamicInventory: false, inventoryScripts: false, limit: "", hardLimit: "",
    } }),
  });
  assert.equal(launch.status, 201, await launch.clone().text());
  const { id } = await launch.json();
  const runner = "/api/v1/configure-runner";
  const claim = () => client(`${runner}/claim`, poolToken, { method: "POST" });
  const claims = await Promise.all([claim(), claim()]);
  assert.deepEqual(claims.map(response => response.status).sort(), [200, 204]);
  const attempt = await claims.find(response => response.status === 200).json();
  assert.equal(attempt.runId, id);
  const report = (path, method, body) => client(`${runner}/attempts/${attempt.attemptId}/${path}`, attempt.leaseToken, {
    method, body, headers: { "X-TerraPod-Fence": String(attempt.fence) },
  });
  const download = await report("archive", "GET");
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), archive);
  const target = { name: "fixture", identity: "b".repeat(64) };
  assert.ok((await report("targets", "PUT", JSON.stringify([target]))).ok);
  for (const kind of ["log", "events", "payloads"]) {
    assert.ok((await report(`artifacts/${kind}`, "PUT", kind === "log" ? "fixture changed\n" : "")).ok);
  }
  assert.ok((await report("complete", "PUT", JSON.stringify({ outcome: "success", exitCode: 0, hosts: [{
    name: target.name, ok: 1, changed: 1, failures: 0, unreachable: 0, ignored: 0,
    rescued: 0, skipped: 0, sawUnreachable: false,
  }] }))).ok);
  const log = `${base}/runs/${id}/artifacts/log`;
  assert.equal((await client(log, "")).status, 401);
  assert.equal(await (await client(log, operatorToken)).text(), "fixture changed\n");
  const other = (await (await create()).json()).id;
  assert.equal((await client(log.replace(base, `/api/v1/fixture/workspaces/${other}`), operatorToken)).status, 404);
  assert.deepEqual(await (await client(`${base}/state-versions`, operatorToken)).json(), { count: 0 });
});

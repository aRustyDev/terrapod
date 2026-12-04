import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

export const workerNodeBanner = { js: "import * as __sigstoreCrypto from 'node:crypto'; import * as __sigstoreUtil from 'node:util'; const require = (name) => name === 'crypto' ? __sigstoreCrypto : name === 'util' ? __sigstoreUtil : (() => { throw new Error('unsupported: ' + name) })();" };

export const credentials = {
  publisher: "fixture-publisher-token",
  reader: "fixture-reader-token",
  outsider: "fixture-outsider-token",
  admin: "fixture-administrator-token",
};

export const fixturePrincipals = {
  publisher: { id: "publisher@fixture.example", role: "write", labels: { team: "registry" } },
  reader: { id: "reader@fixture.example", role: "read", labels: { team: "registry" } },
  outsider: { id: "other@fixture.example", role: "write", labels: { team: "other" } },
  admin: { id: "admin@fixture.example", role: "admin" },
};

export const authorization = role => ({ authorization: `Bearer ${credentials[role]}` });

export async function workerFixture(options = {}) {
  const project = new URL("../", import.meta.url);
  const script = await build({
    entryPoints: [fileURLToPath(new URL(options.entry ?? "src/index.ts", project))],
    bundle: true, format: "esm", target: "es2024", platform: "node", write: false,
    external: ["cloudflare:workers"],
    banner: workerNodeBanner,
    plugins: options.buildPlugins ?? [],
  });
  const authTokens = Object.fromEntries(Object.entries(credentials).map(([role, token]) =>
    [createHash("sha256").update(token).digest("hex"), fixturePrincipals[role]]));
  const optionsForWorker = {
    host: "127.0.0.1",
    modules: [{ type: "ESModule", path: "registry.mjs", contents: script.outputFiles[0].text }],
    compatibilityDate: "2026-11-25",
    compatibilityFlags: ["nodejs_compat", "enable_ctx_exports"],
    bindings: { AUTH_TOKENS: JSON.stringify(authTokens), GRANT_KEY: "89".repeat(32), CACHE_ONLY: "true", ...options.bindings },
    d1Databases: { DB: "registry-test" },
    r2Buckets: { ARTIFACTS: "registry-test-artifacts", STAGING: "registry-test-staging" },
    ...(options.serviceBindings ? { serviceBindings: options.serviceBindings } : {}),
    ...(options.outboundService ? { outboundService: options.outboundService } : {}),
  };
  const mf = new Miniflare(convertV4MiniflareOptions(optionsForWorker));
  try {
    const db = await mf.getD1Database("DB");
    const migrations = new URL("migrations/", project);
    for (const file of (await readdir(migrations)).filter(name => name.endsWith(".sql")).sort()) {
      const sql = await readFile(new URL(file, migrations), "utf8");
      await db.batch(sql.split(";").filter(statement => statement.trim()).map(statement => db.prepare(statement)));
    }
    const updateBindings = async values => {
      Object.assign(optionsForWorker.bindings, values);
      await mf.setOptions(convertV4MiniflareOptions(optionsForWorker));
    };
    return { mf, db, updateBindings, artifacts: await mf.getR2Bucket("ARTIFACTS"), url: await mf.ready };
  } catch (error) {
    await mf.dispose();
    throw error;
  }
}

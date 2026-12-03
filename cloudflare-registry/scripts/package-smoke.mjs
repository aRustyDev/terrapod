import { execFile } from "node:child_process";
import { readFile, writeFile, mkdtemp } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import assert from "node:assert/strict";

const [origin, authFile, mode] = process.argv.slice(2);
if (!origin || !authFile || !["warm", "sealed"].includes(mode)) {
  throw new Error("Usage: node scripts/package-smoke.mjs <origin> <fixture credentials file> <warm|sealed>");
}
const { tokens } = JSON.parse(await readFile(authFile, "utf8"));
const work = await mkdtemp(join(tmpdir(), "terrapod-package-smoke-"));
const base = new URL("/api/v1/package-cache/", origin);
const npmRegistry = new URL("npm/", base);
const rc = join(work, ".npmrc");
await writeFile(rc, `//${npmRegistry.host}${npmRegistry.pathname}:_authToken=${tokens.reader}\n`, { mode: 0o600 });
const pipIndex = new URL("pypi/simple/", base);
pipIndex.username = "fixture";
pipIndex.password = tokens.reader;
const run = promisify(execFile);
const env = { ...process.env, npm_config_userconfig: rc, npm_config_cache: join(work, "npm-cache"),
  PIP_INDEX_URL: pipIndex.href, PIP_EXTRA_INDEX_URL: "", PIP_CONFIG_FILE: "/dev/null", PIP_DISABLE_PIP_VERSION_CHECK: "1", PIP_NO_CACHE_DIR: "1" };
await run("npm", ["pack", "is-number@7.0.0", "--registry", npmRegistry.href, "--ignore-scripts", "--prefer-online"], { cwd: work, env });
await run("pip3", ["download", "--no-deps", "--only-binary=:all:", "six==1.17.0"], { cwd: work, env });
const filenames = ["is-number-7.0.0.tgz", "six-1.17.0-py2.py3-none-any.whl"];
const result = Object.fromEntries(await Promise.all(filenames.map(async file =>
  [file, createHash("sha256").update(await readFile(join(work, file))).digest("hex")])));
if (mode === "sealed") {
  const missing = await fetch(new URL("npm/registry-fixture-deliberately-missing", base), {
    headers: { authorization: `Bearer ${tokens.reader}` },
  });
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /sealed/i);
}
console.log(JSON.stringify({ mode, ...result }));

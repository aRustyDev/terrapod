// Read-only evidence directly from D1, independent of the control API's JSON responses.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const [database, raceFile, output] = process.argv.slice(2);
assert.match(database ?? "", /^[a-f0-9-]{36}$/, "Supply the isolated scale D1 UUID");
assert.ok(raceFile && output, "Usage: node deploy/phase1-d1-receipt.mjs SCALE_D1_ID race.json receipt.json");
const evidence = JSON.parse(await readFile(raceFile, "utf8"));
const ids = [evidence.hosted?.run, evidence.privateRun?.run, evidence.eligible];
for (const id of ids) assert.match(id ?? "", /^run-[a-f0-9-]{36}$/);
assert.equal(new Set(ids).size, 3);
const sql = "SELECT r.id,r.workspace_id,r.status,r.runner_policy,a.phase,a.owner,a.claimed_at," +
  "(SELECT group_concat(pool_id, ',') FROM run_pool_assignments p WHERE p.run_id=r.id) AS pool_ids" +
  " FROM managed_runs r LEFT JOIN run_attempts a ON a.run_id=r.id" +
  " WHERE r.id IN (" + ids.map(id => "'" + id + "'").join(",") + ") ORDER BY r.id,a.phase";
const cf = fileURLToPath(new URL("../node_modules/.bin/cf", import.meta.url));
const { stdout } = await promisify(execFile)(cf, ["d1", "raw", database, "--sql", sql], { maxBuffer: 2 * 1024 * 1024 });
const rows = JSON.parse(stdout);
const receipt = JSON.stringify({ schema: "terrapod.phase1.d1-observation.v1", database, runs: ids,
  observed_at: new Date().toISOString(), source: "Cloudflare D1 raw query", rows }, null, 2) + "\n";
await writeFile(output, receipt, { flag: "wx", mode: 0o600 });
console.log(JSON.stringify({ file: output, sha256: createHash("sha256").update(receipt).digest("hex") }));

import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const output = await build({ entryPoints: ["src/tfe-runs.ts"], bundle: true, format: "esm", platform: "node", write: false });
const { tfeLogRoute } = await import("data:text/javascript;base64," + Buffer.from(output.outputFiles[0].text).toString("base64"));
const id = "run-00000000-0000-0000-0000-000000000001";
const path = "/api/tfe/v2/plans/plan-00000000-0000-0000-0000-000000000001/log";
function fixture({ missing = false, broker = false } = {}) {
  const env = {
    DB: { prepare(sql) { return { bind() { return { async first() {
      if (sql.includes("FROM run_attempts")) return { log_key: "log", log_transfer_id: broker ? "transfer" : null, log_plain_size: 4 };
      if (sql.includes("FROM managed_runs")) return { id, workspace_id: "ws", status: "applied" };
      if (sql.includes("FROM upstream_artifact_transfers")) return { wrapped_key: "wrapped" };
      throw new Error(sql);
    } }; } }; } },
    ARTIFACTS: { async head() { return { size: 4 }; }, async get() { return missing ? null : { body: new Response("data").body }; } },
    BROKER: { async fetch() { return new Response(null, { status: 503 }); } },
  };
  return () => tfeLogRoute(new Request("https://fixture" + path), env, path, async () => {});
}
test("first log range failures are reported before response headers", async () => {
  await assert.rejects(fixture({ missing: true })(), { status: 503, message: "Log content is unavailable" });
  await assert.rejects(fixture({ broker: true })(), { status: 503, message: "Log key broker unavailable" });
});
test("available first log range retains framing", async () => {
  const response = await fixture()();
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [2, 100, 97, 116, 97, 3]);
});

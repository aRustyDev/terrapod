import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const bundle = await build({ entryPoints: ["src/control.ts"], bundle: true, format: "esm", platform: "node", write: false,
  external: ["cloudflare:workers"] });
const { handle } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64"));
const id = "run-00000000-0000-0000-0000-000000000001";
const workspace = "ws-00000000-0000-0000-0000-000000000001";

test("admin can stop only an already fenced run, and both hosted phases must confirm stop", async () => {
  let runStatus = "applying", response = true, calls = [], audit = [];
  const env = { ADMIN_TOKEN: "admin", TRANSFER_TOKEN: "internal", DB: { prepare(sql) { return { bind(...args) { return {
    async first() {
      if (sql.startsWith("SELECT r.* FROM managed_runs")) return { id, workspace_id: workspace, status: runStatus };
      if (sql.startsWith("SELECT principal, workspace_id FROM workspace_tokens")) return { principal: "user", workspace_id: workspace };
      throw new Error("Unexpected query: " + sql);
    },
    async run() {
      assert.equal(sql, "INSERT INTO audit VALUES (?,?,?,?,?)");
      audit.push(args);
      return { success: true };
    },
  }; } }; } }, COMPUTE: { async fetch(url, init) {
    calls.push([url, init.headers["X-Terrapod-Internal"]]);
    return Response.json({ stopped: response, destroyed: true }, { status: response ? 200 : 503 });
  } } };
  const request = token => new Request("https://control/api/v1/runs/" + id + "/actions/stop-hosted", {
    method: "POST", headers: { authorization: "Bearer " + token },
  });
  await assert.rejects(handle(request("admin"), env), error => error.status === 409);
  await assert.rejects(handle(request("workspace-token"), env), error => error.status === 403);
  assert.equal(calls.length, 0);
  assert.equal(audit.length, 0);
  runStatus = "state_diverged";
  response = false;
  await assert.rejects(handle(request("admin"), env), error => error.status === 503);
  assert.equal(calls.length, 2, "A failure in one phase must not skip containment of the other");
  assert.deepEqual(audit.map(entry => entry[3]), ["run.hosted_stop.requested:" + id]);
  calls = []; response = true;
  const result = await handle(request("admin"), env);
  assert.equal(result.status, 200); assert.equal((await result.json()).data.attributes.stopped, true);
  assert.deepEqual(audit.slice(1).map(entry => entry[3]), ["run.hosted_stop.requested:" + id, "run.hosted_stop.verified:" + id]);
  assert.ok(audit.every(entry => entry[1] === workspace && entry[2] === "bootstrap-admin"));
  assert.deepEqual(calls, [[`https://compute/run/${id}/plan/stop`, "internal"], [`https://compute/run/${id}/apply/stop`, "internal"]]);
});

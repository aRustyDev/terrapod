import assert from "node:assert/strict";
import test from "node:test";
import { containHostedAttempt } from "./hosted-attempt-containment.mjs";

const run = "run-11111111-1111-1111-1111-111111111111";
const json = status => new Response(JSON.stringify({data:{attributes:{status}}}), {status:200});
test("active hosted attempt is fenced before stopping both phases", async () => {
  const calls = []; let state = "applying";
  const request = async (path, method) => {
    calls.push(path);
    if (method === "POST" && path.endsWith("/cancel")) { state = "state_diverged"; return new Response(null,{status:200}); }
    if (method === "POST" && path.endsWith("/stop-hosted")) return new Response(null,{status:200});
    return json(state);
  };
  assert.equal(await containHostedAttempt(run,request), "state_diverged");
  assert.deepEqual(calls.map(path => path.split("/").at(-1)), [run,"cancel",run,"stop-hosted"]);
});

test("cannot stop or report success until the run fence is verified", async () => {
  const calls = [];
  await assert.rejects(containHostedAttempt(run, async (path, method) => {
    calls.push(path);
    return method === "POST" ? new Response(null,{status:200}) : json("applying");
  }), /remains active/);
  assert.equal(calls.some(path => path.endsWith("/stop-hosted")),false);
});

test("failed stop is surfaced after fencing", async () => {
  await assert.rejects(containHostedAttempt(run, async (path, method) =>
    method === "POST" ? new Response(null,{status:503}) : json("applied")), /stop was not verified/);
});

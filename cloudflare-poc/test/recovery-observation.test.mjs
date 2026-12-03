import assert from "node:assert/strict";
import { test } from "node:test";
import { observeDivergedRun } from "./recovery-observation.mjs";

const parse = async response => {
  if (response.status !== 200) throw new Error("HTTP " + response.status);
  return response.json();
};

test("poll retries only temporary network and gateway failures", async () => {
  for (const error of [new TypeError("fetch failed"), new DOMException("timeout", "TimeoutError"),
    new DOMException("aborted", "AbortError")]) {
    assert.equal(await observeDivergedRun(async () => { throw error; }, parse), null);
  }
  for (const status of [429, 502, 503, 504]) {
    assert.equal(await observeDivergedRun(async () => new Response("temporary", { status }), parse), null);
  }
  await assert.rejects(observeDivergedRun(async () => { throw new TypeError("programming error"); }, parse), /programming error/);
  await assert.rejects(observeDivergedRun(async () => { throw new Error("unexpected"); }, parse), /unexpected/);
});

test("poll rejects authorization errors and returns only a divergent run", async () => {
  for (const status of [401, 403, 404, 500]) {
    await assert.rejects(observeDivergedRun(async () => new Response(null, {status}), parse), new RegExp("HTTP " + status));
  }
  assert.equal(await observeDivergedRun(async () => Response.json({attributes:{status:"applying"}}), parse), null);
  const diverged = {attributes:{status:"state_diverged"}};
  assert.deepEqual(await observeDivergedRun(async () => Response.json(diverged), parse), diverged);
});

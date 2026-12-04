import assert from "node:assert/strict";
import { test } from "node:test";
import { recoveryOperator } from "./operator-client.mjs";

test("promotion retries a conflict and lost response with the same request", async () => {
  const requests = [];
  const receipt = { epoch: 2, sequence: 1 };
  const call = recoveryOperator({
    origin: "https://fixture.example", token: "synthetic", scenario: "cold",
    fetchImpl: async (url, options) => {
      requests.push([url.pathname, options.method, options.body]);
      if (requests.length === 1) return new Response(null, { status: 409 });
      if (requests.length === 2) throw new TypeError("Connection lost after promotion committed");
      return Response.json({ value: receipt });
    },
  });
  assert.deepEqual(await call("promote"), receipt);
  assert.deepEqual(requests, Array(3).fill(["/cold", "POST", '{"verb":"promote"}']));
});

test("operator retries are bounded and apply only to retryable promotion errors", async () => {
  for (const [verb, status, expectedAttempts] of [["promote", 503, 3], ["promote", 403, 1], ["close", 503, 1]]) {
    let attempts = 0;
    const call = recoveryOperator({
      origin: "https://fixture.example", token: "synthetic", scenario: "warm",
      fetchImpl: async () => { attempts++; return new Response(null, { status }); },
    });
    await assert.rejects(call(verb), { message: `warm fixture ${verb} failed with HTTP ${status}` });
    assert.equal(attempts, expectedAttempts);
  }
});

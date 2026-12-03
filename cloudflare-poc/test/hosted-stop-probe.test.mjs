import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";

const bundle = await build({ entryPoints: ["test/hosted-stop-probe/worker.ts"], bundle: true, format: "esm", platform: "node", write: false });
const { default: worker } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64"));
const run = "run-11111111-1111-1111-1111-111111111111";

test("isolated probe only reveals a selected identity and dispatches with its secret", async () => {
  const calls = [];
  const env = { PROBE_TOKEN: "random", RUNNER: { idFromName(name) { calls.push(name); return { toString: () => "a".repeat(64) }; } },
    COMPUTE: { fetch(url, options) { calls.push([url, options.method]); return new Response(null, {status:202}); } } };
  const request = (path, method, token) => worker.fetch(new Request("https://probe" + path, {method, headers: {authorization: token}}), env);
  assert.equal((await request(`/run/${run}/apply`, "POST", "Bearer bad")).status, 403);
  assert.equal((await request("/run/not-a-run/apply", "POST", "Bearer random")).status, 404);
  assert.equal((await request(`/id/${run}/apply`, "POST", "Bearer random")).status, 404);
  assert.equal(calls.length, 0);
  const identity = await request(`/id/${run}/apply`, "GET", "Bearer random");
  assert.equal((await identity.json()).id, "a".repeat(64));
  assert.equal(calls[0], run + ":apply");
  assert.equal((await request(`/run/${run}/apply`, "POST", "Bearer random")).status, 202);
  assert.deepEqual(calls[1], [`https://compute/run/${run}/apply`, "POST"]);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

// Test the actual entrypoint with no DB or storage bindings: any missed guard
// will throw rather than silently allowing a mutation during cutover.
const wrapper = `
  import worker from './src/index.ts';
  export { StateEvents, WorkspaceLists } from './src/index.ts';
  export default { async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (path === '/__test_scheduled') {
      await worker.scheduled({}, env, ctx); return new Response('scheduled');
    }
    if (path === '/__test_queue') {
      const calls = { ack: 0, retry: 0 };
      const message = { body: {id:'event',workspace_id:'workspace'},
        ack() { calls.ack++; }, retry() { calls.retry++; } };
      await worker.queue({messages:[message]}, env, ctx); return Response.json(calls);
    }
    return worker.fetch(request, env, ctx);
  } };
`;

test("opt-in maintenance rejects requests, stops scheduled work and retries queue events", async () => {
  const bundle = await build({ stdin: { contents: wrapper, resolveDir: process.cwd(), sourcefile: "maintenance-test.ts", loader: "ts" },
    bundle: true, format: "esm", platform: "node", target: "es2024", write: false, external: ["cloudflare:workers"] });
  for (const paused of [false, true]) {
    const worker = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: "control",
      modules: [{ type: "ESModule", path: "control.mjs", contents: bundle.outputFiles[0].text }],
      compatibilityDate: "2026-11-18", compatibilityFlags: ["nodejs_compat"],
      bindings: { MAINTENANCE_MODE: paused ? "true" : "false" },
    }] }));
    try {
      const base = (await worker.ready).origin;
      const health = await fetch(base + "/healthz");
      assert.equal(health.status, paused ? 503 : 200);
      if (paused) {
        assert.equal(health.headers.get("retry-after"), "60");
        for (const path of ["/internal/runner/claim", "/internal/transfers/test/commit", "/api/tfe/v2/runs"]) {
          assert.equal((await fetch(base + path, { method: "POST" })).status, 503);
        }
        const scheduled = await fetch(base + "/__test_scheduled");
        assert.equal(scheduled.status, 200);
        const queue = await fetch(base + "/__test_queue");
        assert.equal(queue.status, 200);
        assert.deepEqual(await queue.json(), { ack: 0, retry: 1 });
      }
    } finally { await worker.dispose(); }
  }
});

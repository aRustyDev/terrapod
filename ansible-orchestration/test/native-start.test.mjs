import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

test("a rejected Container start leaves the approved launch redispatchable", async () => {
  const bundle = await build({
    entryPoints: ["src/native-worker.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    plugins: [{
      name: "test-durable-object",
      setup(plugin) {
        plugin.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "workers", namespace: "test" }));
        plugin.onLoad({ filter: /^workers$/, namespace: "test" }, () => ({
          contents: "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
        }));
      },
    }],
  });
  const code = bundle.outputFiles[0].text;
  const { NativeRunner } = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
  const starts = [];
  const container = {
    running: false,
    start(options) {
      starts.push(options.env.TP_LAUNCH_ID);
      if (starts.length === 1) throw new Error("Container capacity unavailable");
      this.running = true;
    },
    async setInactivityTimeout() {},
    async monitor() {},
  };
  const state = {
    container,
    storage: { get: async () => true },
    blockConcurrencyWhile: callback => callback(),
    waitUntil() {},
  };
  const runner = new NativeRunner(state, {
    FIXTURE_CREDENTIALS: JSON.stringify({ users: {}, runners: [{ id: "runner", token: "fixture-only-token" }] }),
    NATIVE_IMAGE: "registry.cloudflare.com/fixture/native@sha256:" + "a".repeat(64),
    NATIVE_ORIGIN: "https://fixture.workers.dev",
  });
  await assert.rejects(runner.start("launch"), /Container capacity unavailable/);
  await runner.start("launch");
  await runner.start("launch");
  assert.deepEqual(starts, ["launch", "launch"]);
});

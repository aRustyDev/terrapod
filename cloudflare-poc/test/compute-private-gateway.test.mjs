import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const bundle = await build({ entryPoints: ["src/compute.ts"], bundle: true, format: "esm", platform: "node", write: false,
  plugins: [{ name: "mock-worker", setup(build) {
    build.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "worker", namespace: "mock" }));
    build.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }" }));
  } }] });
const { GatewayContainer, RunnerContainer, default: compute } = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64"));
const path = "/api/v1/state-versions/sv-00000000-0000-0000-0000-000000000001/actions/rollback";
const headers = { authorization: "Bearer operator", "X-Terrapod-Internal": "gateway-secret" };

test("maintenance rejects new gateway and runner work while preserving scheduled assignments", async () => {
  let closed = 0, accessed = 0, starts = 0, alarmAt;
  const socket = { async close() { closed++; } };
  const storage = { async get() { return undefined; }, async setAlarm(value) { alarmAt = value; }, async put() { throw new Error("unexpected assignment write"); } };
  const container = { running: false, start() { starts++; } };
  const ctx = { container, storage, blockConcurrencyWhile: fn => fn() };
  const env = { MAINTENANCE_MODE: "true", OPERATOR_STATE_ENABLED: "true", TRANSFER_TOKEN: "gateway-secret",
    GATEWAY: { getByName() { accessed++; throw new Error("unexpected gateway access"); } },
    RUNNER: { getByName() { accessed++; throw new Error("unexpected runner access"); } } };
  const gateway = new GatewayContainer(ctx, env);
  await compute.connect(socket, env);
  await gateway.connect(socket);
  assert.equal(closed, 2);
  assert.equal((await gateway.fetch(new Request("https://compute" + path, { method: "POST", headers }))).status, 503);
  assert.equal((await compute.fetch(new Request("https://compute" + path, { method: "POST", headers }), env)).status, 503);
  assert.equal((await compute.fetch(new Request("https://compute/run/run-00000000-0000-0000-0000-000000000001/plan", { method: "POST" }), env)).status, 503);
  const runner = new RunnerContainer(ctx, env);
  await assert.rejects(runner.schedule({ run: "run-1", phase: "plan" }), /maintenance/);
  await runner.alarm();
  assert.ok(alarmAt > Date.now());
  assert.equal(accessed, 0);
  assert.equal(starts, 0);
});

test("hosted stop fences delayed dispatches and alarms and destroys only the selected phase", async () => {
  const values = new Map(); let alarm = null, starts = 0, destroys = 0, enterDestroy, releaseDestroy;
  const entered = new Promise(resolve => { enterDestroy = resolve; });
  const unblock = new Promise(resolve => { releaseDestroy = resolve; });
  const storage = { async get(key) { return values.get(key); }, async put(key, value) { values.set(key, value); },
    async getAlarm() { return alarm; }, async setAlarm(value) { alarm = value; }, async deleteAlarm() { alarm = null; } };
  const container = { running: true, async destroy() { destroys++; enterDestroy(); await unblock; this.running = false; },
    start() { starts++; this.running = true; }, async setInactivityTimeout() {}, monitor: async () => {} };
  let tail = Promise.resolve();
  const ctx = { storage, container, waitUntil() {}, blockConcurrencyWhile(fn) {
    const result = tail.then(fn); tail = result.catch(() => {}); return result;
  } };
  const instance = new RunnerContainer(ctx, {});
  const stopped = instance.stop(); await entered;
  const delayed = instance.schedule({ run: "run-a", phase: "apply" });
  const alarmDelivery = instance.alarm();
  releaseDestroy();
  assert.deepEqual(await stopped, { stopped: true, destroyed: true });
  await Promise.all([delayed, alarmDelivery]);
  assert.equal(values.get("stopped"), true); assert.equal(alarm, null);
  assert.equal(starts, 0); assert.equal(destroys, 1);
  assert.deepEqual(await instance.stop(), { stopped: true, destroyed: false });
  assert.equal(destroys, 1);

  const phaseCalls = [];
  const env = { TRANSFER_TOKEN: "internal", RUNNER: { getByName(name) { phaseCalls.push(name); return instance; } } };
  const path = "/run/run-00000000-0000-0000-0000-000000000001/apply/stop";
  assert.equal((await compute.fetch(new Request("https://compute" + path, { method: "POST" }), env)).status, 403);
  assert.equal(phaseCalls.length, 0);
  assert.equal((await compute.fetch(new Request("https://compute" + path, { method: "POST", headers: { "X-Terrapod-Internal": "internal" } }), env)).status, 200);
  assert.deepEqual(phaseCalls, ["run-00000000-0000-0000-0000-000000000001:apply"]);
});

test("failed destroy leaves a durable stop fence and is never reported as stopped", async () => {
  const values = new Map(); let starts = 0;
  const ctx = { storage: { async get(key) { return values.get(key); }, async put(key, value) { values.set(key, value); },
    async deleteAlarm() {}, async setAlarm() { throw new Error("must not reschedule"); } },
    container: { running: true, async destroy() { throw new Error("unavailable"); }, start() { starts++; } },
    blockConcurrencyWhile: fn => fn() };
  const instance = new RunnerContainer(ctx, {});
  await assert.rejects(instance.stop(), /unavailable/);
  await instance.schedule({ run: "run-a", phase: "apply" });
  await instance.alarm();
  assert.equal(values.get("stopped"), true); assert.equal(starts, 0);
});

test("private gateway checks route and capability, cold-starts, stays warm and stops when idle", async () => {
  const oldScheduler = globalThis.scheduler;
  globalThis.scheduler = { wait: async () => {} };
  let starts = 0, stops = 0, probes = 0, forwards = 0, alarms = 0;
  const container = { running: false, start(options) { starts++; this.running = true; assert.equal(options.env.TP_INTERNAL_LISTEN, "0.0.0.0:8080"); },
    async destroy() { stops++; this.running = false; }, async setInactivityTimeout() {},
    getTcpPort(port) { assert.equal(port, 8080); return { async fetch(input, init) {
      if (typeof input === "string") { probes++; assert.equal(init.headers["X-Terrapod-Internal"], "gateway-secret"); return new Response(null, { status: 204 }); }
      forwards++; assert.equal(new URL(input.url).pathname, path); assert.equal(input.headers.get("authorization"), "Bearer operator");
      return new Response("ok", { status: 201 });
    } }; } };
  const ctx = { container, blockConcurrencyWhile: fn => fn(), storage: { async setAlarm() { alarms++; } } };
  const env = { OPERATOR_STATE_ENABLED: "true", TRANSFER_TOKEN: "gateway-secret", CONTROL_URL: "https://control", TLS_CERT_PEM: "cert", TLS_KEY_PEM: "key" };
  const instance = new GatewayContainer(ctx, env);
  try {
    assert.equal((await instance.fetch(new Request("https://compute" + path, { method: "POST" }))).status, 403);
    assert.equal((await instance.fetch(new Request("https://compute/api/v1/workspaces/x", { method: "POST", headers }))).status, 403);
    assert.equal(starts, 0);
    for (let i = 0; i < 2; i++) assert.equal((await instance.fetch(new Request("https://compute" + path, { method: "POST", headers }))).status, 201);
    assert.equal(starts, 1); assert.equal(probes, 2); assert.equal(forwards, 2); assert.equal(alarms, 2);
    await instance.alarm(); assert.equal(stops, 1);
    assert.equal((await instance.fetch(new Request("https://compute" + path, { method: "POST", headers }))).status, 201);
    assert.equal(starts, 2);
    let called = false;
    const runtime = { ...env, GATEWAY: { getByName() { called = true; return instance; } } };
    assert.equal((await compute.fetch(new Request("https://compute" + path, { method: "POST" }), runtime)).status, 403);
    assert.equal(called, false);
  } finally { globalThis.scheduler = oldScheduler; }
});

test("private gateway never forwards a write if readiness fails", async () => {
  const oldScheduler = globalThis.scheduler; globalThis.scheduler = { wait: async () => {} };
  let forwards = 0, probes = 0;
  const container = { running: true, async setInactivityTimeout() {}, getTcpPort() { return { async fetch(input) { if (typeof input === "string") { probes++; return new Response(null, { status: 503 }); } forwards++; return new Response(); } }; } };
  const ctx = { container, blockConcurrencyWhile: fn => fn(), storage: { async setAlarm() {} } };
  try {
    const instance = new GatewayContainer(ctx, { OPERATOR_STATE_ENABLED: "true", TRANSFER_TOKEN: "gateway-secret" });
    assert.equal((await instance.fetch(new Request("https://compute" + path, { method: "POST", headers }))).status, 503);
    assert.equal(probes, 40); assert.equal(forwards, 0);
  } finally { globalThis.scheduler = oldScheduler; }
});

test("idle alarm cannot stop a gateway while a rollback is in flight", async () => {
  const oldScheduler = globalThis.scheduler; globalThis.scheduler = { wait: async () => {} };
  let release, entered, stops = 0;
  const started = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const container = { running: true, async setInactivityTimeout() {}, async destroy() { stops++; this.running = false; }, getTcpPort() {
    return { async fetch(input) { if (typeof input === "string") return new Response(null, { status: 204 }); entered(); await blocked; return new Response("ok"); } };
  } };
  const ctx = { container, blockConcurrencyWhile: fn => fn(), storage: { async setAlarm() {} } };
  try {
    const instance = new GatewayContainer(ctx, { OPERATOR_STATE_ENABLED: "true", TRANSFER_TOKEN: "gateway-secret" });
    const pending = instance.fetch(new Request("https://compute" + path, { method: "POST", headers }));
    await started; await instance.alarm(); assert.equal(stops, 0);
    release(); await pending; await instance.alarm(); assert.equal(stops, 1);
  } finally { release?.(); globalThis.scheduler = oldScheduler; }
});

test("fixture uploads preserve the signed query on the private Container port", async () => {
  const path = "/api/tfe/v2/configuration-versions/cv-00000000-0000-0000-0000-000000000001/upload?token=fixture";
  let forwarded;
  const port = { async fetch(input) {
    if (typeof input === "string") return new Response(null, { status: 204 });
    forwarded = input;
    return new Response(null, { status: 201 });
  } };
  const ctx = {
    container: { running: true, getTcpPort(number) { assert.equal(number, 8443); return port; },
      async setInactivityTimeout() {} },
    storage: { async setAlarm() {} }, blockConcurrencyWhile: fn => fn(),
  };
  const env = { FIXTURE_HTTP_TRANSFERS: "true", TRANSFER_TOKEN: "internal" };
  const gateway = new GatewayContainer(ctx, env);
  env.GATEWAY = { getByName: () => gateway };
  const request = new Request("https://fixture" + path, { method: "PUT", body: "archive" });
  assert.equal((await compute.fetch(request, env)).status, 201);
  assert.equal(forwarded.url, "http://container" + path);
  assert.equal(await forwarded.text(), "archive");
  assert.equal((await compute.fetch(new Request("https://fixture/internal/transfers/ready"), env)).status, 404);
});

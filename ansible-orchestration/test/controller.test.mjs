import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { test } from "node:test";
import { client, fixtureCredentials, manualSmoke } from "./smoke.mjs";

export async function worker(t, settings = {}) {
  const code = await build({ entryPoints: ["src/worker.ts"], bundle: true, platform: "node", format: "esm", write: false });
  const credentials = settings.credentials ?? fixtureCredentials();
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: "127.0.0.1", workers: [{
      name: "fixture", modules: [{ type: "ESModule", path: "worker.mjs", contents: code.outputFiles[0].text }],
      compatibilityDate: "2026-11-18", compatibilityFlags: ["nodejs_compat"],
      d1Databases: { DB: "ansible-db" }, r2Buckets: { ARTIFACTS: "fixture-artifacts" },
      bindings: { FIXTURE_CREDENTIALS: JSON.stringify(credentials), ...settings.bindings },
    }],
    ...(settings.persist ? { resourcePersistencePath: settings.persist } : {}),
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  if (!settings.reuse) {
    for (const name of (await readdir("migrations")).sort()) {
      const sql = await readFile("migrations/" + name, "utf8");
      await db.batch(sql.split(";").filter(statement => statement.trim()).map(statement => db.prepare(statement)));
    }
    await db.prepare(await readFile("test/fixture-grants.sql", "utf8")).run();
  }
  return { call: client((path, options) => mf.dispatchFetch("http://localhost" + path, options), credentials), db, mf, credentials };
}

test("manual job admission, pinned launch, workspace and pool scopes, and duplicate runner delivery", async t => {
  const { call } = await worker(t);
  await manualSmoke(call);
});

test("workflow authorization, approval replay, timeout and recovery branch", async t => {
  const { call, db } = await worker(t);
  const { api, job, workspace } = await import("./smoke.mjs");
  const { randomUUID } = await import("node:crypto");
  const jobTemplate = await call(api + "/job-templates", { method: "POST", expected: 201, data: job() });
  const template = await call(api + "/workflow-templates", { method: "POST", expected: 201, data: {
    "workspace-id": workspace, name: "Approval fixture",
    survey: [{ name: "simulate", type: "boolean", default: true }],
    nodes: [
      { id: "gate", kind: "approval", "timeout-ms": 60_000 },
      { id: "run", kind: "job", "template-id": jobTemplate.id, "answer-mapping": { dry_run: "simulate" } },
      { id: "recover", kind: "job", "template-id": jobTemplate.id, "answer-mapping": { dry_run: "simulate" } },
    ],
    edges: [{ from: "gate", to: "run", on: "success" }, { from: "gate", to: "recover", on: "failure" }],
  } });
  const launch = async () => call(api + "/workflow-templates/" + template.id + "/launch", {
    method: "POST", expected: 201, key: randomUUID(), data: {},
  });
  const action = (record, choice) => api + "/launches/" + record.id + "/nodes/gate/actions/" + choice;
  const first = await launch();
  await call(action(first, "approve"), { method: "POST", expected: 403 });
  const approved = await call(action(first, "approve"), { method: "POST", actor: "approver" });
  const replay = await call(action(first, "approve"), { method: "POST", actor: "approver" });
  assert.equal(replay.attributes.revision, approved.attributes.revision);
  assert.deepEqual(approved.attributes.nodes.map(node => node.status), ["succeeded", "queued", "skipped"]);
  const second = await launch();
  const denied = await call(action(second, "deny"), { method: "POST", actor: "approver" });
  assert.deepEqual(denied.attributes.nodes.map(node => node.status), ["denied", "skipped", "queued"]);
  const third = await launch();
  const code = await build({ entryPoints: ["src/worker.ts"], bundle: true, platform: "node", format: "esm", write: false });
  const { expireApprovals, controller } = await import("data:text/javascript;base64," + Buffer.from(code.outputFiles[0].text).toString("base64"));
  await expireApprovals(controller({ DB: db }, "system:clock", third.attributes.nodes[0].deadline));
  const expired = await call(api + "/launches/" + third.id);
  assert.deepEqual(expired.attributes.nodes.map(node => node.status), ["timed-out", "skipped", "queued"]);
  await call(action(third, "approve"), { method: "POST", actor: "approver", expected: 409 });
});

test("schedule ticks deduplicate, coalesce outage windows and check the owner's current grants", async t => {
  const { call, db } = await worker(t);
  const { api, job, workspace } = await import("./smoke.mjs");
  const template = async () => call(api + "/job-templates", { method: "POST", expected: 201, data: job() });
  const schedule = async target => call(api + "/schedules", { method: "POST", expected: 201, data: {
    "workspace-id": workspace, "target-kind": "job-templates", "target-id": target.id, cron: "*/5 * * * *",
    timezone: "America/New_York", enabled: true, answers: { dry_run: true },
  } });
  const first = await schedule(await template());
  const second = await schedule(await template());
  const tick = Date.parse(first.attributes["next-at"]);
  const code = await build({ entryPoints: ["src/worker.ts"], bundle: true, platform: "node", format: "esm", write: false });
  const { controller, reconcileSchedules } = await import("data:text/javascript;base64," + Buffer.from(code.outputFiles[0].text).toString("base64"));
  // The second timer belongs to a subsequently revoked principal.
  await db.prepare("UPDATE ansible_schedules SET owner = 'reader' WHERE id = ?").bind(second.id).run();
  const due = tick + 15 * 60_000;
  const clock = controller({ DB: db }, "system:clock", due);
  await Promise.all([reconcileSchedules(clock, due), reconcileSchedules(clock, due)]);
  const records = await call(api + "/launches?workspace-id=" + workspace);
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].attributes.schedule, { id: first.id, occurrence: tick });
  assert.equal((await call(api + "/schedules/" + first.id)).attributes.version, first.attributes.version + 1);
  await call(api + "/schedules/" + first.id, { method: "PATCH", expected: 409, data: { version: first.attributes.version, enabled: false } });
  assert.equal((await call(api + "/schedules/" + second.id)).attributes.blocked, "Workspace capability required");
  const disabled = await call(api + "/schedules/" + second.id, { method: "PATCH", data: { enabled: false } });
  assert.equal(disabled.attributes.enabled, false);
});

test("restart preserves cancellation and a lost-runner fence", async t => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { randomUUID } = await import("node:crypto");
  const { api, internal, job } = await import("./smoke.mjs");
  const persist = await mkdtemp(join(tmpdir(), "ansible-test-"));
  const first = await worker(t, { persist });
  const template = await first.call(api + "/job-templates", { method: "POST", expected: 201, data: job() });
  const launch = call => call(api + "/job-templates/" + template.id + "/launch", {
    method: "POST", expected: 201, key: randomUUID(), data: { answers: { dry_run: true } },
  });
  const claimOptions = { method: "POST", actor: "runner", data: { "claim-id": randomUUID() } };
  const record = await launch(first.call);
  const claim = await first.call(internal + "/claims", claimOptions);
  const recordPath = api + "/launches/" + record.id;
  await first.call(recordPath + "/actions/cancel", { method: "POST", actor: "reader", expected: 403 });
  const cancelled = await first.call(recordPath + "/actions/cancel", { method: "POST" });
  assert.equal(cancelled.attributes.status, "cancelling");
  await first.mf.dispose();

  const second = await worker(t, { persist, reuse: true, credentials: first.credentials });
  t.after(() => rm(persist, { recursive: true, force: true }));
  const replay = await second.call(internal + "/claims", claimOptions);
  assert.equal(replay.id, claim.id);
  assert.equal(replay.attributes.job, undefined);
  const attempt = internal + "/attempts/" + claim.id;
  assert.equal((await second.call(attempt, { actor: "runner" })).attributes.status, "cancelling");
  const result = { targets: ["fixture"], hosts: [{ host: "fixture", status: "unreached" }] };
  await second.call(attempt + "/events", {
    method: "POST", actor: "runner", expected: 409, data: { sequence: 1, kind: "result", status: "failed", result },
  });
  const stop = { method: "POST", actor: "runner", data: { sequence: 1, kind: "stopped", result } };
  await Promise.all([second.call(attempt + "/events", stop), second.call(attempt + "/events", stop)]);
  const settled = await second.call(recordPath);
  assert.equal(settled.attributes.status, "cancelled");
  assert.deepEqual(settled.attributes.nodes[0].result.hosts, result.hosts);
  assert.equal(settled.attributes.revision, cancelled.attributes.revision + 1);

  const uncertain = await launch(second.call);
  const claimed = await second.call(internal + "/claims", { ...claimOptions, data: { "claim-id": randomUUID() } });
  const code = await build({ entryPoints: ["src/worker.ts"], bundle: true, platform: "node", format: "esm", write: false });
  const { controller, reconcileAttempts } = await import("data:text/javascript;base64," + Buffer.from(code.outputFiles[0].text).toString("base64"));
  await reconcileAttempts(controller({ DB: second.db }, "system:clock", Date.parse(claimed.attributes["expires-at"])));
  const path = api + "/launches/" + uncertain.id;
  assert.equal((await second.call(path)).attributes.status, "reconciling");
  await second.call(internal + "/claims", { ...claimOptions, data: { "claim-id": randomUUID() }, expected: 204 });
  await second.call(internal + "/attempts/" + claimed.id + "/events", stop);
  assert.equal((await second.call(path)).attributes.status, "failed");
});

test("TerraPod bearer sessions use authoritative workspace grants and are fenced after revocation", async t => {
  const { call: fixtureCall, db, mf, credentials } = await worker(t, {
    bindings: { ANSIBLE_AUTH_MODE: "terrapod" },
  });
  const { api, workspace, job } = await import("./smoke.mjs");
  await db.batch([
    db.prepare("CREATE TABLE workspaces (id TEXT PRIMARY KEY, deleted_at INTEGER)"),
    db.prepare("CREATE TABLE identity_grants (principal_id TEXT, workspace_id TEXT, capability TEXT, PRIMARY KEY(principal_id, workspace_id, capability))"),
    db.prepare("CREATE TABLE identity_tokens (token_hash TEXT PRIMARY KEY, principal_id TEXT, expires_at INTEGER, revoked_at INTEGER)"),
    db.prepare("INSERT INTO workspaces (id) VALUES (?), ('another-workspace')").bind(workspace),
  ]);
  const users = {};
  const session = actor => {
    const token = "cli." + randomBytes(32).toString("base64url");
    users[actor] = token;
    return createHash("sha256").update(token).digest("hex");
  };
  async function seed(actor, capabilities, target = workspace, ttl = 300) {
    const hash = session(actor);
    await db.batch([
      db.prepare("INSERT INTO identity_tokens VALUES (?, ?, unixepoch() + ?, NULL)").bind(hash, actor, ttl),
      ...capabilities.map(capability => db.prepare("INSERT INTO identity_grants VALUES (?, ?, ?)").bind(actor, target, capability)),
    ]);
    return hash;
  }
  const operatorHash = await seed("operator", ["run:read", "run:apply", "run:cancel", "ansible:manage", "ansible:approve"]);
  await seed("reader", ["run:read", "state:read"]);
  await seed("approver", ["run:read", "ansible:approve"]);
  await seed("outsider", ["run:read"], "another-workspace");
  await seed("expired", ["run:read"], workspace, -1);
  await seed("state-only", ["state:read"]);
  const call = client((path, options) => mf.dispatchFetch("http://localhost" + path, options), { users, runners: credentials.runners });
  const permissions = api + "/workspaces/" + workspace + "/permissions";
  await fixtureCall(permissions, { expected: 401 });
  await call(permissions, { actor: "expired", expected: 401 });
  await call(permissions, { actor: "outsider", expected: 404 });
  await call(permissions, { actor: "state-only", expected: 403 });
  assert.deepEqual((await call(permissions, { actor: "reader" })).attributes, {
    actor: "reader", capabilities: ["run:read"], "container-dispatch": false,
  });
  await call(api + "/job-templates", { method: "POST", actor: "reader", data: job(), expected: 403 });
  const template = await call(api + "/job-templates", { method: "POST", data: job(), expected: 201 });
  const workflow = await call(api + "/workflow-templates", { method: "POST", expected: 201, data: {
    "workspace-id": workspace, name: "Approval", nodes: [{ id: "review", kind: "approval" }], edges: [],
  } });
  const launch = await call(api + "/workflow-templates/" + workflow.id + "/launch", {
    method: "POST", data: {}, key: randomUUID(), expected: 201,
  });
  const approval = api + "/launches/" + launch.id + "/nodes/review/actions/approve";
  await call(approval, { method: "POST", expected: 403 });
  await call(approval, { method: "POST", actor: "reader", expected: 403 });
  await call(approval, { method: "POST", actor: "approver" });
  const schedule = await call(api + "/schedules", { method: "POST", expected: 201, data: {
    "workspace-id": workspace, "target-kind": "job-templates", "target-id": template.id,
    cron: "*/10 * * * *", timezone: "America/New_York", enabled: true, answers: { dry_run: true },
  } });
  await call(api + "/schedules/" + schedule.id, { method: "PATCH", data: { enabled: false } });

  const code = await build({ entryPoints: ["src/worker.ts"], bundle: true, platform: "node", format: "esm", write: false });
  const { controller } = await import("data:text/javascript;base64," + Buffer.from(code.outputFiles[0].text).toString("base64"));
  const admitted = controller({ DB: db, ANSIBLE_AUTH_MODE: "terrapod" }, "operator", Date.now, operatorHash);
  await admitted.require(workspace, "ansible:manage");
  await db.prepare("UPDATE identity_tokens SET revoked_at = unixepoch() WHERE token_hash = ?").bind(operatorHash).run();
  await assert.rejects(admitted.createDefinition("job-templates", workspace, job()), { status: 403 });
  await call(permissions, { expected: 401 });
  await db.prepare("UPDATE workspaces SET deleted_at = unixepoch() WHERE id = ?").bind(workspace).run();
  await call(permissions, { actor: "reader", expected: 404 });
});

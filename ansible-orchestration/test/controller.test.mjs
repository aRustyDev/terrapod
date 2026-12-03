import assert from "node:assert/strict";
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
      bindings: { FIXTURE_CREDENTIALS: JSON.stringify(credentials) },
    }],
    ...(settings.persist ? { d1Persist: settings.persist } : {}),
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

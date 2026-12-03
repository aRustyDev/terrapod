import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { api, internal, job, workspace, client, manualSmoke } from "./smoke.mjs";

const [base, secrets, stage = "full"] = process.argv.slice(2);
const { FIXTURE_CREDENTIALS } = JSON.parse(await readFile(secrets, "utf8"));
const call = client((path, options) => fetch(new URL(path, base), options), JSON.parse(FIXTURE_CREDENTIALS));

async function waitFor(probe, description) {
  const deadline = Date.now() + 4 * 60_000;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result) return result;
    await delay(3000);
  }
  throw new Error("Timed out waiting for " + description);
}

await call("/readyz", { expected: 204 });
console.log(JSON.stringify(await manualSmoke(call)));
if (stage === "manual") process.exit(0);

const workflow = await call(api + "/workflow-templates", { method: "POST", expected: 201, data: {
  "workspace-id": workspace, name: "Hosted gate fixture", nodes: [{ id: "gate", kind: "approval", "timeout-ms": 10_000 }], edges: [],
} });
const launch = async () => call(api + "/workflow-templates/" + workflow.id + "/launch", {
  method: "POST", expected: 201, key: randomUUID(), data: {},
});
const decide = async (record, action, actor, expected) => call(api + "/launches/" + record.id + "/nodes/gate/actions/" + action,
  { method: "POST", actor, expected });
const approved = await launch();
await decide(approved, "approve", "operator", 403);
assert.equal((await decide(approved, "approve", "approver", 200)).attributes.status, "succeeded");
assert.equal((await decide(await launch(), "deny", "approver", 200)).attributes.status, "failed");
const timed = await launch();
const expired = waitFor(async () => {
  const record = await call(api + "/launches/" + timed.id);
  return record.attributes.nodes[0].status === "timed-out";
}, "the hosted approval deadline");

async function verifySchedule() {
  const nextMinute = new Date(Date.now() + 70_000).getUTCMinutes();
  const record = await call(api + "/schedules", { method: "POST", expected: 201, data: {
    "workspace-id": workspace, "target-kind": "workflow-templates", "target-id": workflow.id, cron: nextMinute + " * * * *",
    timezone: "UTC", enabled: true,
  } });
  const path = api + "/schedules/" + record.id;
  await waitFor(async () => (await call(path)).attributes["last-at"], "a hosted Cron Trigger");
  await call(path, { method: "PATCH", data: { enabled: false } });
  const launches = await call(api + "/launches?workspace-id=" + workspace);
  const scheduled = launches.filter(item => item.attributes.schedule?.id === record.id);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].attributes.actor, "operator");
  return true;
}

async function verifyCancellation() {
  const template = await call(api + "/job-templates", { method: "POST", expected: 201, data: job() });
  const launched = await call(api + "/job-templates/" + template.id + "/launch", {
    method: "POST", expected: 201, key: randomUUID(), data: { answers: { dry_run: true } },
  });
  const claim = { method: "POST", actor: "runner", data: { "claim-id": randomUUID() } };
  const attempt = await call(internal + "/claims", claim);
  assert.equal(attempt.attributes["launch-id"], launched.id);
  const path = api + "/launches/" + launched.id;
  assert.equal((await call(path + "/actions/cancel", { method: "POST" })).attributes.status, "cancelling");
  assert.equal((await call(internal + "/claims", claim)).attributes.job, undefined);
  const event = { method: "POST", actor: "runner", data: { sequence: 1, kind: "stopped" } };
  await Promise.all([call(internal + "/attempts/" + attempt.id + "/events", event), call(internal + "/attempts/" + attempt.id + "/events", event)]);
  assert.equal((await call(path)).attributes.status, "cancelled");
  return true;
}

const checks = [expired, stage === "workflow" ? false : verifySchedule(), stage === "full" ? verifyCancellation() : false];
const [approvalTimeout, cron, cancellation] = await Promise.all(checks);
console.log(JSON.stringify({ approvalTimeout, cron, cancellation }));

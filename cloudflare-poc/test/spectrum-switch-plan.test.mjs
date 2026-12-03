import { test } from "node:test";
import assert from "node:assert/strict";
import { planSwitch } from "../deploy/spectrum-switch-plan.mjs";

test("offline Spectrum switch preserves the complete original request", () => {
  const snapshot = { id: "a".repeat(32), protocol: "tcp/443", dns: { type: "CNAME", name: "fixture.example" },
    traffic_type: "worker", tls: "off", origin_worker_id: "b".repeat(32), created_on: "fixture", ip_firewall: false };
  const plan = planSwitch(snapshot, "c".repeat(32));
  assert.equal(plan.app, snapshot.id);
  assert.equal(plan.original.origin_worker_id, snapshot.origin_worker_id);
  assert.deepEqual({ ...plan.switched, origin_worker_id: plan.original.origin_worker_id }, plan.original);
  assert.ok(!("created_on" in plan.original));
  assert.throws(() => planSwitch({ ...snapshot, unknown_option: true }, "c".repeat(32)));
  assert.throws(() => planSwitch(snapshot, snapshot.origin_worker_id));
  assert.throws(() => planSwitch({ ...snapshot, protocol: "tcp/22" }, "c".repeat(32)));
});

test("current Worker-origin response without explicit TLS preserves mutable fields", () => {
  const snapshot = { id: "a".repeat(32), protocol: "tcp/443", dns: { type: "CNAME", name: "upload.fixture" },
    traffic_type: "worker", origin_worker_id: "b".repeat(32), origin_worker_name: "existing", origin_worker_status: "available" };
  const plan = planSwitch(snapshot, "c".repeat(32));
  assert.equal(plan.original.origin_worker_id, snapshot.origin_worker_id);
  assert.ok(!("tls" in plan.original));
  assert.ok(!("origin_worker_name" in plan.original));
});

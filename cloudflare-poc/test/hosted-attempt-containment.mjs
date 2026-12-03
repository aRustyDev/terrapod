import assert from "node:assert/strict";

// request is bound to the isolated control and supplies a bounded timeout.
export async function containHostedAttempt(run, request) {
  assert.match(run, /^run-[a-f0-9-]{36}$/);
  const path = "/api/v1/runs/" + run;
  const response = await request(path);
  assert.equal(response.status, 200, "Cannot inspect hosted attempt");
  let status = (await response.json()).data.attributes.status;
  if (["queued", "planning", "planned", "apply_queued", "applying"].includes(status)) {
    const cancelled = await request(path + "/actions/cancel", "POST", {});
    if (cancelled.status !== 200 && cancelled.status !== 409) throw new Error("Cannot fence hosted run");
    const after = await request(path);
    assert.equal(after.status, 200, "Cannot verify hosted run fence");
    status = (await after.json()).data.attributes.status;
  }
  assert.ok(["applied", "cancelled", "state_diverged", "failed"].includes(status), "Hosted run remains active");
  const stopped = await request(path + "/actions/stop-hosted", "POST", {});
  assert.equal(stopped.status, 200, "Hosted attempt stop was not verified");
  return status;
}

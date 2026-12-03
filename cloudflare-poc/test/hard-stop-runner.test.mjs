import assert from "node:assert/strict";
import { test } from "node:test";
import { hardStopRunner } from "./hard-stop-runner.mjs";

function fixture() {
  let killed = false, patched = false, state = "sv-baseline";
  const calls = [];
  const pod = { metadata: { name: "job-pod", uid: "pod-uid" }, status: { containerStatuses: [
    { name: "runner", containerID: "containerd://" + "a".repeat(64), restartCount: 0, state: { running: {} } },
  ] } };
  const options = {
    jobName: "apply-job", expectedImage: "runner:pinned", baseline: "sv-baseline",
    async patchJob(name) { calls.push("patch"); assert.equal(name, "apply-job"); patched = true; },
    async getJob() { return { metadata: { name: "apply-job" }, spec: { backoffLimit: patched ? 0 : 3,
      template: { spec: { restartPolicy: "Never", containers: [{ name: "runner", image: "runner:pinned" }] } } } }; },
    async getPods() { return [structuredClone(pod)]; },
    async kill(id) { calls.push("kill"); assert.equal(id, "a".repeat(64)); killed = true; pod.status.containerStatuses[0].state = { terminated: { exitCode: 137 } }; },
    async currentState() { return state; },
    async wait(fn) { return await fn(); },
  };
  return { options, calls, pod, get killed() { return killed; }, changeState() { state = "sv-new"; } };
}

test("hard interruption disables Job retries and verifies a SIGKILL without changing state", async () => {
  const f = fixture();
  const result = await hardStopRunner(f.options);
  assert.deepEqual(f.calls, ["patch", "kill"]);
  assert.deepEqual(result, { pod: "job-pod", podUID: "pod-uid", containerID: "a".repeat(64), exitCode: 137 });
});

test("hard interruption refuses to kill when the state or Job retry guard has changed", async () => {
  const changed = fixture(); changed.changeState();
  await assert.rejects(hardStopRunner(changed.options), /State changed before/);
  assert.equal(changed.killed, false);
  const retry = fixture(); retry.options.patchJob = async () => {};
  await assert.rejects(hardStopRunner(retry.options), /must not be retried/);
  assert.equal(retry.killed, false);
  const invalid = fixture(); invalid.pod.status.containerStatuses[0].containerID = "docker://unexpected";
  await assert.rejects(hardStopRunner(invalid.options), /identified containerd/);
  assert.equal(invalid.killed, false);
});

test("hard interruption rejects graceful exits, a replacement pod, and a late state commit", async () => {
  for (const failure of ["exit", "replacement", "state"]) {
    const f = fixture();
    f.options.kill = async () => {
      f.pod.status.containerStatuses[0].state = { terminated: { exitCode: failure === "exit" ? 143 : 137 } };
      if (failure === "replacement") f.pod.metadata.uid = "replacement";
      if (failure === "state") f.changeState();
    };
    await assert.rejects(hardStopRunner(f.options), /SIGKILL|pod changed|State changed/);
  }
});

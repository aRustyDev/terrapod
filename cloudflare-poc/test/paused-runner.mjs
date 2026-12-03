import assert from "node:assert/strict";

// Pause the entire exact task; no Kubernetes Secret or runner token is read.
export const FIXTURE_JOB_DEADLINE_SECONDS = 2700;
const MINIMUM_REMAINING_SECONDS = 1500;

export async function pauseRunner({jobName, expectedImage, baseline, getJob, patchJob, getPods, pause, taskState, currentState, now = Date.now}) {
  assert.equal(await currentState(), baseline, "State changed before interruption");
  const before = await getJob(jobName);
  assert.equal(before.metadata.name, jobName);
  assert.equal(before.spec.template.spec.restartPolicy, "Never");
  assert.equal(before.spec.template.spec.containers.find(c => c.name === "runner")?.image, expectedImage);
  const patch = {spec:{backoffLimit:0, activeDeadlineSeconds:FIXTURE_JOB_DEADLINE_SECONDS}};
  await patchJob(jobName, patch);
  const job = await getJob(jobName);
  assert.equal(job.metadata.name, jobName);
  assert.equal(job.spec.backoffLimit, 0);
  assert.equal(job.spec.activeDeadlineSeconds, FIXTURE_JOB_DEADLINE_SECONDS, "Job deadline was not extended");
  assert.equal(job.spec.template.spec.restartPolicy, "Never");
  assert.equal(job.spec.template.spec.containers.find(c => c.name === "runner")?.image, expectedImage);
  const startedAt = Date.parse(job.status?.startTime ?? "");
  assert.ok(Number.isFinite(startedAt), "Job start time is unavailable");
  assert.ok(startedAt <= now() + 60_000 && startedAt + FIXTURE_JOB_DEADLINE_SECONDS * 1000 - now() >= MINIMUM_REMAINING_SECONDS * 1000,
    "Job deadline does not leave enough time for the lease and recovery observation");
  const pods = await getPods(jobName);
  assert.equal(pods.length, 1);
  const pod = pods[0], status = pod.status.containerStatuses?.find(c => c.name === "runner");
  assert.ok(status?.state?.running && status.restartCount === 0 && pod.metadata.uid && pod.metadata.name);
  const containerID = /^containerd:\/\/([a-f0-9]{64})$/.exec(status.containerID ?? "")?.[1];
  assert.ok(containerID);
  assert.equal(await currentState(), baseline, "State changed before pause");
  await pause(containerID);
  assert.equal(await taskState(containerID), "PAUSED", "Runner task did not pause");
  const after = await getPods(jobName);
  assert.equal(after.length, 1); assert.equal(after[0].metadata.uid, pod.metadata.uid);
  assert.equal(await currentState(), baseline, "State changed during pause");
  return {pod:pod.metadata.name, podUID:pod.metadata.uid, containerID, paused:true};
}

export function rejectedRunnerWrites(logs) {
  // Return only fixed categories and numeric statuses; never expose raw logs.
  const plain = logs.replace(/\u001b\[[0-9;]*m/g, "");
  const line = needle => plain.split(/\r?\n/).find(l => l.includes(needle) && /\bstatus[=:]\s*(401|403|409)\b/.test(l));
  const state = line("FATAL: state upload failed"), callback = line("state-diverged signal POST failed");
  const code = l => Number(/\bstatus[=:]\s*(401|403|409)\b/.exec(l)?.[1]);
  return state && callback ? {state:code(state), callback:code(callback)} : null;
}

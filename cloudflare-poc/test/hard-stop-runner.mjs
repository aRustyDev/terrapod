import assert from "node:assert/strict";

// Observe the process that is about to be killed and fail closed if Kubernetes
// could retry it or if state has advanced while the fixture was being set up.
export async function hardStopRunner({ jobName, expectedImage, baseline, getJob, patchJob, getPods, kill, currentState, wait }) {
  assert.equal(await currentState(), baseline, "State changed before hard interruption");
  await patchJob(jobName);
  const job = await getJob(jobName);
  assert.equal(job.metadata.name, jobName);
  assert.equal(job.spec.backoffLimit, 0, "Interrupted apply must not be retried by Kubernetes");
  assert.equal(job.spec.template.spec.restartPolicy, "Never");
  const runner = job.spec.template.spec.containers.find(container => container.name === "runner");
  assert.equal(runner?.image, expectedImage);
  const before = await getPods(jobName);
  assert.equal(before.length, 1, "Expected exactly one apply Job pod");
  const pod = before[0];
  const status = pod.status.containerStatuses?.find(item => item.name === "runner");
  assert.ok(status?.state?.running && status.restartCount === 0, "Runner must be running before interruption");
  assert.ok(pod.metadata.name && pod.metadata.uid, "Runner pod identity is missing");
  const containerID = /^containerd:\/\/([a-f0-9]{64})$/.exec(status.containerID ?? "")?.[1];
  assert.ok(containerID, "Runner must have an identified containerd container");
  assert.equal(await currentState(), baseline, "State changed before SIGKILL");
  // Signal from the kind node's parent PID namespace. Signalling PID 1 from
  // kubectl exec inside the container can succeed without killing it.
  await kill(containerID);
  const after = await wait(async () => {
    const pods = await getPods(jobName);
    assert.equal(pods.length, 1, "Apply Job created another pod after interruption");
    assert.equal(pods[0].metadata.uid, pod.metadata.uid, "Apply pod changed during interruption");
    const current = pods[0].status.containerStatuses?.find(item => item.name === "runner");
    if (!current?.state?.terminated) return null;
    assert.equal(current.restartCount, 0, "Runner restarted after interruption");
    assert.equal(current.state.terminated.exitCode, 137, "Runner did not terminate from SIGKILL");
    return current.state.terminated;
  });
  assert.equal(await currentState(), baseline, "State changed during hard interruption");
  return { pod: pod.metadata.name, podUID: pod.metadata.uid, containerID, exitCode: after.exitCode };
}

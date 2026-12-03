import assert from "node:assert/strict";

// Operates only on the disposable kind namespace selected by the caller.
// Each containment step is independent so an API or signal failure cannot
// prevent the remaining cleanup; failures are reported after all attempts.
export async function containFixtureJobs({ kube, kill, listTasks, expectedImage, wait }) {
  const failures = [];
  const attempt = async (label, operation) => {
    try { return await operation(); } catch { failures.push(label); return null; }
  };
  const jobs = await attempt("list fixture jobs", async () => JSON.parse(await kube("get", "jobs", "-o", "json")).items);
  for (const job of jobs ?? []) {
    await attempt("disable job retries", async () => {
      assert.match(job.metadata.name, /^tprun-[a-f0-9]{16}-(plan|apply)$/);
      await kube("patch", "job", job.metadata.name, "--type=merge", "-p", '{"spec":{"backoffLimit":0}}');
    });
  }
  const pods = await attempt("list fixture pods", async () => JSON.parse(await kube("get", "pods", "-o", "json")).items);
  const killed = [];
  for (const pod of pods ?? []) {
    if (!pod.metadata.labels?.["job-name"]) continue;
    await attempt("kill fixture pod", async () => {
      assert.ok((jobs ?? []).some(job => job.metadata.uid === pod.metadata.ownerReferences?.find(ref => ref.kind === "Job")?.uid));
      for (const status of pod.status.containerStatuses ?? []) {
        if (!status.state?.running) continue;
        assert.equal(pod.spec.containers.find(container => container.name === status.name)?.image, expectedImage);
        const id = /^containerd:\/\/([a-f0-9]{64})$/.exec(status.containerID ?? "")?.[1];
        assert.ok(id);
        killed.push(id);
        await kill(id);
      }
    });
  }
  await attempt("delete fixture jobs", async () => {
    await kube("delete", "jobs", "--all", "--grace-period=0", "--force", "--wait=true", "--timeout=60s");
    const remaining = JSON.parse(await kube("get", "jobs", "-o", "json")).items;
    assert.equal(remaining.length, 0, "Fixture jobs remain");
    await wait(async () => {
      const remainingPods = JSON.parse(await kube("get", "pods", "-o", "json")).items;
      return remainingPods.every(pod => !pod.metadata.labels?.["job-name"]);
    });
  });
  await attempt("verify containerd tasks stopped", async () => {
    const listing = await listTasks();
    for (const id of killed) assert.ok(!listing.split("\n").some(line => line.startsWith(id) && /\b(?:RUNNING|PAUSED)\b/.test(line)), "Runner task remains active or paused");
  });
  return failures;
}

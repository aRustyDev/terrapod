import assert from "node:assert/strict";

// The fixture compensator may delete namespace jobs, so no other workloads
// may be present when the isolated drill starts.
export function validateFixtureNamespace(controllers, pods) {
  const deployments = controllers.filter(item => item.kind === "Deployment");
  assert.deepEqual(deployments.map(item => item.metadata.name), ["terrapod-listener"], "Expected only the fixture listener deployment");
  const replicas = controllers.filter(item => item.kind === "ReplicaSet");
  for (const replica of replicas) {
    assert.ok(replica.metadata.ownerReferences?.some(owner =>
      owner.kind === "Deployment" && owner.name === "terrapod-listener" && owner.uid === deployments[0].metadata.uid), "Unexpected ReplicaSet");
  }
  const allowed = new Set(replicas.map(replica => replica.metadata.uid));
  for (const item of controllers) {
    assert.ok(["Deployment", "ReplicaSet"].includes(item.kind), "Unexpected namespace workload controller");
  }
  for (const pod of pods) {
    assert.equal(pod.metadata.labels?.app, "terrapod-phase1-listener", "Unexpected namespace pod");
    assert.ok(pod.metadata.ownerReferences?.some(owner => owner.kind === "ReplicaSet" && allowed.has(owner.uid)),
      "Listener pod does not belong to the fixture deployment");
  }
}

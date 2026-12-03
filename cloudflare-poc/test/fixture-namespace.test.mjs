import assert from "node:assert/strict";
import test from "node:test";
import {validateFixtureNamespace} from "./fixture-namespace.mjs";

const deployment = {kind:"Deployment",metadata:{name:"terrapod-listener",uid:"dep"}};
const replica = {kind:"ReplicaSet",metadata:{uid:"rep",ownerReferences:[{kind:"Deployment",name:"terrapod-listener",uid:"dep"}]}};
const pod = {metadata:{labels:{app:"terrapod-phase1-listener"},ownerReferences:[{kind:"ReplicaSet",uid:"rep"}]}};

test("namespace preflight accepts only listener-owned workloads", () => {
  validateFixtureNamespace([deployment,replica],[pod]);
  assert.throws(() => validateFixtureNamespace([deployment,replica,{kind:"Job",metadata:{name:"other"}}],[pod]), /Unexpected namespace workload controller/);
  assert.throws(() => validateFixtureNamespace([deployment,{kind:"DaemonSet",metadata:{name:"other"}}],[]), /Unexpected namespace workload controller/);
  assert.throws(() => validateFixtureNamespace([deployment,replica],[{metadata:{labels:{app:"other"}}}]), /Unexpected namespace pod/);
  assert.throws(() => validateFixtureNamespace([deployment,replica],[{...pod,metadata:{...pod.metadata,ownerReferences:[{kind:"ReplicaSet",uid:"other"}]}}]), /does not belong/);
});

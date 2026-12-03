import assert from "node:assert/strict";
import test from "node:test";
import { containFixtureJobs } from "./interruption-containment.mjs";

const id = "a".repeat(64);
const job = { metadata: { name: "tprun-0123456789abcdef-apply", uid: "job-uid" } };
const pod = { metadata: { labels: { "job-name": job.metadata.name }, ownerReferences: [{kind:"Job", uid:"job-uid"}] },
  spec: { containers: [{name:"runner", image:"runner-image"}] },
  status: { containerStatuses: [{name:"runner", state:{running:{}}, containerID:"containerd://" + id}] } };

test("containment kills the exact runner, deletes jobs, and verifies no live task", async () => {
  const calls = []; let deleted = false;
  const kube = async (...args) => {
    calls.push(args.join(" "));
    if (args[0] === "get" && args[1] === "jobs") return JSON.stringify({items:deleted ? [] : [job]});
    if (args[0] === "get" && args[1] === "pods") return JSON.stringify({items:deleted ? [] : [pod]});
    if (args[0] === "delete") deleted = true;
    return "";
  };
  const failures = await containFixtureJobs({ kube, expectedImage:"runner-image",
    kill: async target => { assert.equal(target,id); calls.push("kill"); },
    listTasks: async () => "", wait: async check => assert.equal(await check(),true) });
  assert.deepEqual(failures, []);
  assert.ok(calls.indexOf("kill") < calls.findIndex(call => call.startsWith("delete jobs")));
});

test("a failed signal does not prevent job deletion and is reported", async () => {
  let deleted = false;
  const kube = async (...args) => {
    if (args[0] === "get" && args[1] === "jobs") return JSON.stringify({items:deleted ? [] : [job]});
    if (args[0] === "get" && args[1] === "pods") return JSON.stringify({items:deleted ? [] : [pod]});
    if (args[0] === "delete") deleted = true;
    return "";
  };
  const failures = await containFixtureJobs({ kube, expectedImage:"runner-image",
    kill: async () => { throw new Error("signal failed"); }, listTasks: async () => id + " 1 RUNNING",
    wait: async check => assert.equal(await check(),true) });
  assert.equal(deleted,true);
  assert.deepEqual(failures, ["kill fixture pod", "verify containerd tasks stopped"]);
});

test("a failed job listing still attempts physical cleanup and reports uncertainty", async () => {
  let deleted = false;
  const kube = async (...args) => {
    if (args[0] === "get" && args[1] === "jobs" && !deleted) throw new Error("API unavailable");
    if (args[0] === "get") return JSON.stringify({items:[]});
    if (args[0] === "delete") deleted = true;
    return "";
  };
  const failures = await containFixtureJobs({ kube, expectedImage:"runner-image", kill: async () => {},
    listTasks: async () => "", wait: async check => assert.equal(await check(),true) });
  assert.equal(deleted,true);
  assert.deepEqual(failures, ["list fixture jobs"]);
});

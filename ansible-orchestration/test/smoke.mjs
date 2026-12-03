import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const api = "/api/v1/ansible";
export const internal = "/internal/ansible/v1";
export const workspace = "fixture-workspace";
export function fixtureCredentials() {
  const token = () => randomBytes(32).toString("hex");
  return {
    users: Object.fromEntries(["operator", "approver", "reader", "outsider"].map(id => [id, token()])),
    runners: [
      { id: "runner", workspace, pool: "fixture-pool", token: token() },
      { id: "wrong-pool", workspace, pool: "other-pool", token: token() },
    ],
  };
}

export function client(fetcher, credentials) {
  return async (path, { method = "GET", actor = "operator", data, key, expected = 200 } = {}) => {
    const token = credentials.users[actor] ?? credentials.runners.find(runner => runner.id === actor)?.token;
    const response = await fetcher(path, {
      method,
      headers: {
        ...(token ? { Authorization: "Bearer " + token } : {}),
        ...(data ? { "Content-Type": "application/vnd.api+json" } : {}),
        ...(key ? { "Idempotency-Key": key } : {}),
      },
      ...(data ? { body: JSON.stringify({ data: { attributes: data } }) } : {}),
    });
    const body = response.status === 204 ? null : await response.json();
    assert.equal(response.status, expected, path + " " + JSON.stringify(body?.errors));
    return body?.data;
  };
}

export function job(name = "Synthetic job") {
  return {
    "workspace-id": workspace, name, project: "fixture-project", "source-revision": "main",
    playbook: "site.yml", inventory: "fixture-inventory", image: "fixture-ee", pool: "fixture-pool",
    credentials: ["fixture-credential"], survey: [{ name: "dry_run", type: "boolean", required: true }],
  };
}

export async function manualSmoke(call) {
  const template = await call(api + "/job-templates", { method: "POST", data: job(), expected: 201 });
  const path = api + "/job-templates/" + template.id;
  await call(path, { actor: "outsider", expected: 404 });
  await call(path + "/launch", { actor: "reader", method: "POST", data: {}, key: randomUUID(), expected: 403 });
  await call(path + "/launch", { method: "POST", data: {}, key: randomUUID(), expected: 422 });
  const request = { method: "POST", data: { answers: { dry_run: true } }, key: randomUUID(), expected: 201 };
  const launch = await call(path + "/launch", request);
  const replay = await call(path + "/launch", { ...request, expected: 200 });
  assert.equal(replay.id, launch.id);
  await call(path + "/launch", { ...request, data: { answers: { dry_run: false } }, expected: 409 });
  await call(path, { method: "PATCH", data: { image: "unavailable-image" } });
  await call(path + "/launch", { ...request, key: randomUUID(), expected: 422 });
  await call(path + "/survey", { method: "PUT", data: { questions: [{ name: "replacement", type: "string", default: "latest" }] } });
  await call(internal + "/claims", { actor: "wrong-pool", method: "POST", data: { "claim-id": randomUUID() }, expected: 204 });
  const claimRequest = { actor: "runner", method: "POST", data: { "claim-id": randomUUID() } };
  const claims = await Promise.all([call(internal + "/claims", claimRequest), call(internal + "/claims", claimRequest)]);
  assert.equal(claims[0].id, claims[1].id);
  const pinned = claims[0].attributes.job;
  assert.deepEqual(pinned.answers, { dry_run: true });
  assert.equal(pinned.project, "fixture-project");
  assert.equal(pinned.playbook, "site.yml");
  assert.equal(pinned.pool, "fixture-pool");
  assert.match(pinned.commit, /^[a-f0-9]{40}$/);
  assert.match(pinned.image, /@sha256:[a-f0-9]{64}$/);
  assert.match(pinned.inventory.digest, /^sha256:[a-f0-9]{64}$/);
  assert.equal(pinned.credentials[0].version, "fixture-v1");
  const attempt = internal + "/attempts/" + claims[0].id;
  await call(attempt, { actor: "wrong-pool", expected: 404 });
  const result = { actor: "runner", method: "POST", data: {
    sequence: 1, kind: "result", status: "succeeded", result: { targets: ["fixture"], hosts: [{ host: "fixture", status: "ok" }] },
  } };
  await Promise.all([call(attempt + "/events", result), call(attempt + "/events", result)]);
  const record = await call(api + "/launches/" + launch.id);
  assert.equal(record.attributes.status, "succeeded");
  assert.equal(record.attributes.revision, 3);
  assert.equal(record.attributes.nodes[0].job.credentials, undefined);
  assert.equal(record.attributes.nodes[0].job.answers, undefined);
  assert.equal(record.attributes.nodes[0].result.hosts[0].status, "ok");
  await call(path, { method: "DELETE", expected: 204 });
  assert.equal((await call(path + "/launch", { ...request, expected: 200 })).id, launch.id);
  await call(path + "/launch", { ...request, key: randomUUID(), expected: 404 });
  return { launch: "succeeded", duplicateLaunch: "same record", duplicateClaim: "same attempt", duplicateResult: "one transition" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] && process.argv[3]) {
  const url = new URL(process.argv[2]);
  const { FIXTURE_CREDENTIALS } = JSON.parse(await readFile(process.argv[3], "utf8"));
  const response = await fetch(new URL("/readyz", url));
  assert.equal(response.status, 204);
  console.log(JSON.stringify(await manualSmoke(client((path, options) => fetch(new URL(path, url), options), JSON.parse(FIXTURE_CREDENTIALS)))));
}

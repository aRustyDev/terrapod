import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const prefix = process.env.TP_FIXTURE_PREFIX ?? "";
const token = process.env.TP_VCS_ADMIN_TOKEN;
const provider = process.env.TP_VCS_PROVIDER ?? "github";
const origin = new URL(process.env.TP_VCS_CONTROL_URL ?? "");
if (!/^terrapod-vcs-[0-9a-f]{8,12}$/.test(prefix) || !token ||
    !["github", "gitlab"].includes(provider) || origin.protocol !== "https:" ||
    !new RegExp("^" + prefix + "-control\\.[a-z0-9-]+\\.workers\\.dev$").test(origin.hostname) ||
    origin.username || origin.password || origin.port) {
  throw new Error("Configure an isolated Workers fixture origin and credentials");
}

async function api(path, method = "GET", data, headers = {}, authorized = true) {
  const response = await fetch(new URL(path, origin), {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: { "content-type": "application/vnd.api+json", ...(authorized ? { authorization: "Bearer " + token } : {}), ...headers },
    ...(data === undefined ? {} : { body: typeof data === "string" ? data : JSON.stringify(data) }),
  });
  if (!response.ok) throw new Error(method + " " + path + " returned " + response.status);
  return response.json();
}

const secret = "fixture-webhook-" + randomUUID();
const repo = "fixture/terraform";
const repoUrl = "https://" + provider + ".com/" + repo;
const sha = "1".repeat(40);
let credential = { token: "fixture-token" };
if (provider === "github") {
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  credential = { "private-key": privateKey, "github-app-id": 1, "github-installation-id": 1 };
}
const connection = (await api("/api/v1/vcs-connections", "POST", {
  data: { type: "vcs-connections", attributes: {
    name: "fixture-" + randomUUID(), provider, ...credential, "webhook-secret": secret, "allowed-repositories": [repo],
  } },
})).data.id;
const workspace = (await api("/api/tfe/v2/organizations/default/workspaces", "POST", {
  data: { type: "workspaces",
    attributes: { name: "fixture-" + randomUUID(), "vcs-repo-url": repoUrl },
    relationships: { "vcs-connection": { data: { type: "vcs-connections", id: connection } } },
  },
})).data.id;
const event = JSON.stringify({
  ref: "refs/heads/main", after: sha,
  ...(provider === "github" ? { installation: { id: 1 }, repository: { full_name: repo } } :
    { project: { path_with_namespace: repo, web_url: repoUrl } }),
});
const headers = provider === "github" ? {
  "x-github-event": "push", "x-hub-signature-256": "sha256=" + createHmac("sha256", secret).update(event).digest("hex"),
} : { "x-gitlab-event": "Push Hook", "x-gitlab-token": secret };
const send = () => api("/api/v1/vcs-events/" + provider, "POST", event, headers, false);
await Promise.all([send(), send(), api("/api/v1/vcs-poll", "POST", {})]);

const deadline = Date.now() + 120_000;
let completed;
while (Date.now() < deadline) {
  const { data } = await api("/api/tfe/v2/workspaces/" + workspace + "/runs");
  const runs = data.filter(run => run.attributes["vcs-commit-sha"] === sha && run.attributes["vcs-pull-request-number"] === null);
  assert(runs.length <= 1, "A duplicate tracked-branch run was admitted");
  const run = runs[0];
  if (run?.attributes.status === "planned") {
    completed = run;
    break;
  }
  if (run && ["errored", "canceled"].includes(run.attributes.status)) {
    throw new Error("Fixture plan stopped in " + run.attributes.status + " for " + run.id);
  }
  await delay(2000);
}
assert(completed, "No pinned OpenTofu plan finished before the deadline");
console.log(JSON.stringify({ provider, workspace, connection, run: completed.id, pinnedSha: sha, status: completed.attributes.status }));

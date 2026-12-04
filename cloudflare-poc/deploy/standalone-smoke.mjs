import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const [origin, archivePath, imageDigest, secretsPath] = process.argv.slice(2);
if (!origin || !archivePath || !/^sha256:[a-f0-9]{64}$/.test(imageDigest ?? "") || !secretsPath) {
  throw new Error("Usage: node deploy/standalone-smoke.mjs ORIGIN ARCHIVE IMAGE_DIGEST SECRETS_FILE");
}
const staging = new URL(origin);
if (staging.protocol !== "https:" ||
    !/^terrapod-ansible-staging-[a-f0-9]{12}-control\.[a-z0-9-]+\.workers\.dev$/.test(staging.hostname) ||
    staging.username || staging.password || staging.port || staging.pathname !== "/" || staging.search || staging.hash) {
  throw new Error("Expected the dedicated Ansible staging Worker origin");
}
const { CONFIGURE_STAGING_TOKEN: token } = JSON.parse(await readFile(secretsPath, "utf8"));
const client = (path, method = "GET", body) => fetch(new URL(path, staging), {
  method,
  headers: { Authorization: `Bearer ${token}` },
  body,
  redirect: "error",
  signal: AbortSignal.timeout(15_000),
});
async function expect(path, status, method, body) {
  const response = await client(path, method, body);
  assert.equal(response.status, status, await response.clone().text());
  return response;
}

const archive = await readFile(archivePath);
const archiveSha256 = createHash("sha256").update(archive).digest("hex");
const workspace = (await (await expect("/api/v1/fixture/workspaces", 201, "POST")).json()).id;
const base = `/api/v1/fixture/workspaces/${workspace}`;
const stateVersions = async () => (await (await expect(`${base}/state-versions`, 200)).json()).count;
assert.equal(await stateVersions(), 0);
await expect(`${base}/archives/${archiveSha256}`, 204, "PUT", archive);
const launch = await expect(`${base}/runs`, 201, "POST", JSON.stringify({ spec: {
  archiveSha256, imageDigest, configDirectory: ".", playbook: "site.yml",
  inventoryPaths: ["hosts.yml"], declaredInventory: {}, dynamicInventory: false,
  inventoryScripts: false, limit: "", hardLimit: "",
} }));
const { id } = await launch.json();
const route = `${base}/runs/${id}`;
const deadline = Date.now() + 240_000;
while (Date.now() < deadline) {
  const run = await (await expect(route, 200)).json();
  if (["succeeded", "failed", "cancelled"].includes(run.status)) {
    const log = await expect(`${route}/artifacts/log`, 200).then(r => r.text());
    assert.equal(run.status, "succeeded", log);
    const result = typeof run.result === "string" ? JSON.parse(run.result) : run.result;
    assert.ok(result.hosts.some(host => host.name === "fixture" && host.changed > 0),
      "Expected an actual changed host in the configure report");
    assert.equal(await stateVersions(), 0);
    assert.equal((await fetch(new URL(`${route}/artifacts/log`, staging), { redirect: "error" })).status, 401);
    console.log(JSON.stringify({ workspace, run: id, status: run.status, stateVersions: 0, imageDigest }));
    process.exit(0);
  }
  await new Promise(resolve => setTimeout(resolve, 1500));
}
throw new Error(`Configure run ${id} did not settle in the fixture window`);

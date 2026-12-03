import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const [secretsPath, receiptPath] = process.argv.slice(2);
assert.ok(secretsPath && receiptPath, "Supply the isolated secrets file and receipt path");
const { ADMIN_TOKEN, PUBLIC_URL } = JSON.parse(await readFile(secretsPath, "utf8"));
const api = "/api/tfe/v2";
const prefix = process.env.TP_SCALE_PREFIX ?? "scale-" + randomBytes(5).toString("hex") + "-";
assert.match(prefix, /^scale-[a-f0-9]{10}-$/);
const base = api + "/organizations/default/workspaces";

async function request(path, method = "GET", input, token = ADMIN_TOKEN) {
  return fetch(new URL(path, PUBLIC_URL), {
    method, headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: input === undefined ? undefined : JSON.stringify(input), signal: AbortSignal.timeout(30000),
  });
}

async function create(name, mode = "remote") {
  for (let attempt = 0; attempt < 6; attempt++) {
    const response = await request(base, "POST", { data: { attributes: { name, "execution-mode": mode } } })
      .catch(() => null);
    if (response?.status === 201) return (await response.json()).data;
    const existing = await request(base + "/" + name).catch(() => null);
    if (existing?.status === 200) return (await existing.json()).data;
    if (response && response.status !== 429 && response.status < 500) {
      throw new Error("Workspace create returned " + response.status);
    }
    await delay(250 * 2 ** attempt);
  }
  throw new Error("Workspace creation retries exhausted for " + name);
}

let next = 0;
const started = performance.now();
const ids = new Set();
if (!process.env.TP_SCALE_PREFIX) {
  await Promise.all(Array.from({ length: 32 }, async () => {
    for (;;) {
      const index = next++;
      if (index >= 10000) return;
      const item = await create(prefix + String(index).padStart(5, "0"));
      ids.add(item.id);
      if ((index + 1) % 1000 === 0) console.log("Seeded through index " + (index + 1));
    }
  }));
  assert.equal(ids.size, 10000);
}
const seedSeconds = process.env.TP_SCALE_PREFIX ? null : (performance.now() - started) / 1000;
const list = base + "?search%5Bname%5D=" + encodeURIComponent(prefix) + "&page%5Bsize%5D=100";
const seen = new Set();
let firstWorkspace;
for (let page = 1; page <= 100; page++) {
  const response = await request(list + "&page%5Bnumber%5D=" + page);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.meta.pagination["total-count"], 10000);
  assert.equal(result.data.length, 100);
  if (page === 1) firstWorkspace = result.data[0];
  for (const item of result.data) {
    assert.equal(seen.has(item.id), false);
    seen.add(item.id);
  }
}
assert.equal(seen.size, 10000);
if (ids.size) assert.deepEqual(seen, ids);
const renamePath = api + "/workspaces/" + firstWorkspace.id;
const originalName = firstWorkspace.attributes.name;
const renamedName = originalName + "-renamed";
let response = await request(renamePath, "PATCH", { data: { attributes: { name: renamedName } } });
assert.equal(response.status, 200);
response = await request(list + "&page%5Bnumber%5D=1");
assert.equal(response.status, 200);
assert.equal((await response.json()).data[0].attributes.name, renamedName);
response = await request(renamePath, "PATCH", { data: { attributes: { name: originalName } } });
assert.equal(response.status, 200);
response = await request(list + "&page%5Bnumber%5D=1");
assert.equal(response.status, 200);
assert.equal((await response.json()).data[0].attributes.name, originalName);
const latencies = [];
const errors = {};
const deadline = Date.now() + 30000;
await Promise.all(Array.from({ length: 32 }, async (_, client) => {
  let count = 0;
  while (Date.now() < deadline) {
    const start = performance.now();
    const page = (client + count++) % 100 + 1;
    const response = await request(list + "&page%5Bnumber%5D=" + page).catch(() => null);
    if (response?.status === 200) {
      const result = await response.json();
      assert.equal(result.meta.pagination["total-count"], 10000);
      assert.equal(result.data.length, 100);
      latencies.push(performance.now() - start);
    } else {
      const status = String(response?.status ?? "network");
      errors[status] = (errors[status] ?? 0) + 1;
    }
  }
}));
latencies.sort((a, b) => a - b);
await delay(12000);
const hot = await create("hot-" + randomBytes(6).toString("hex"), "local");
const tokenResponses = await Promise.all(Array.from({ length: 32 }, () =>
  request("/api/v1/workspaces/" + hot.id + "/tokens", "POST")));
const tokens = await Promise.all(tokenResponses.map(async response => {
  assert.equal(response.status, 201);
  return (await response.json()).data.token;
}));
const scoped = await request(base + "?page%5Bsize%5D=100", "GET", undefined, tokens[0]);
assert.equal(scoped.status, 200);
assert.equal((await scoped.json()).meta.pagination["total-count"], 1);
const locks = await Promise.all(tokens.map(token =>
  request(api + "/workspaces/" + hot.id + "/actions/lock", "POST", { Info: "capacity test" }, token)));
assert.equal(locks.filter(response => response.status === 200).length, 1);
assert.equal(locks.filter(response => response.status === 409).length, 31);
const winner = locks.findIndex(response => response.status === 200);
const held = (await locks[winner].json()).data;
assert.equal(held.attributes["lock-reason"], "capacity test");
assert.ok(held.attributes["locked-by"]);
const other = tokens[(winner + 1) % tokens.length];
assert.equal((await request(api + "/workspaces/" + hot.id + "/actions/unlock", "POST", undefined, other)).status, 409);
assert.equal((await request(api + "/workspaces/" + hot.id + "/actions/force-unlock", "POST", undefined, other)).status, 403);
assert.equal((await request(api + "/workspaces/" + hot.id + "/actions/unlock", "POST", undefined, tokens[winner])).status, 200);
assert.equal((await request(api + "/workspaces/" + hot.id + "/actions/force-unlock", "POST")).status, 200);
const percentile = fraction => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * fraction))];
const receipt = { prefix, workspaceCount: seen.size, seedSeconds, requests: latencies.length, errors,
  durationSeconds: 30, p50ms: percentile(0.5), p95ms: percentile(0.95), p99ms: percentile(0.99),
  scopedCount: 1, lockWinners: 1, lockConflicts: 31 };
await writeFile(receiptPath, JSON.stringify(receipt, null, 2), { mode: 0o600 });
console.log(JSON.stringify(receipt));
assert.deepEqual(errors, {}, "Hosted read load returned errors");

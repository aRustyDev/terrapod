import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { connect } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { lifecycle } from "./hosted-lifecycle.mjs";

const run = promisify(execFile);
const repo = new URL("../", import.meta.url);
const api = "/api/tfe/v2";
const admin = randomBytes(24).toString("hex");
const gatewayToken = randomBytes(24).toString("hex");
const runnerToken = randomBytes(24).toString("hex");
const grantKey = randomBytes(32).toString("hex");
let sandbox, pool, control, transfer, gatewayProcess, sopsProcess, db, storage, proxy;
let providerPayloadKeys;
let outputRequests;
let commitFault;
let proofFault;
let sourceFault;

async function reservePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function bundle(entry) {
  const result = await build({
    entryPoints: [new URL(entry, repo).pathname.replaceAll("%20", " ")],
    bundle: true, format: "esm", target: "es2024", platform: "node", write: false,
    external: ["cloudflare:workers"],
  });
  return result.outputFiles[0].text;
}

before(async () => {
  sandbox = await mkdtemp(join(tmpdir(), "terrapod-test-"));
  const gatewayPath = join(sandbox, "transfer");
  const [port, proxyPort, internalPort, controlScript, brokerScript] = await Promise.all([
    reservePort(), reservePort(), reservePort(), bundle("test/configuration-gateway-worker.ts"), bundle("src/broker.ts"),
    run("go", ["build", "-o", gatewayPath, "."], {
      cwd: new URL("transfer", repo),
      env: { ...process.env, GOCACHE: process.env.GOCACHE ?? join(sandbox, "go-cache") },
    }),
  ]);
  transfer = "http://127.0.0.1:" + port;
  const proxyOrigin = "http://127.0.0.1:" + proxyPort;
  const native = {};
  if (process.env.TP_SOPS_BIN) {
    const sopsPort = await reservePort();
    const binary = join(sandbox, "sops-helper");
    await run("go", ["build", "-o", binary, "."], {
      cwd: new URL("broker/sops-helper", repo),
      env: { ...process.env, GOCACHE: process.env.GOCACHE ?? join(sandbox, "go-cache") },
    });
    sopsProcess = spawn(binary, [], { env: {
      ...process.env, SOPS_BIN: process.env.TP_SOPS_BIN, SOPS_LISTEN: "127.0.0.1:" + sopsPort,
    } });
    const origin = "http://127.0.0.1:" + sopsPort;
    for (let i = 0; i < 80; i++) {
      if ((await fetch(origin + "/healthz").catch(() => null))?.status === 204) break;
      await delay(50);
    }
    native.SOPS_NATIVE = async request => fetch(new URL(request.url).pathname.replace(/^\//, origin + "/"), {
      method: "POST", body: await request.text(),
    });
  }
  pool = new Miniflare(convertV4MiniflareOptions({
    host: "127.0.0.1",
    workers: [{
      name: "control",
      modules: [{ type: "ESModule", path: "control.mjs", contents: controlScript }],
      compatibilityDate: "2026-11-18", compatibilityFlags: ["nodejs_compat"],
      bindings: {
        ADMIN_TOKEN: admin, TRANSFER_TOKEN: gatewayToken, RUNNER_TOKEN: runnerToken, FIXTURE_TERRAPOD_VERSION: "2.0.0-beta.7",
        GRANT_SIGNING_KEY: grantKey,
        TRANSFER_URL: transfer, PUBLIC_URL: proxyOrigin, LOCAL_STAGING: "true", OPERATOR_STATE_GATEWAY_ENABLED: "true",
      },
      d1Databases: { DB: "control-db" },
      r2Buckets: { STATE: "state", STAGING: "staging", ARTIFACTS: "artifacts", SECRET_DOCS: "secret-docs" },
      serviceBindings: { BROKER: "broker", OPERATOR_GATEWAY: request => fetch("http://127.0.0.1:" + internalPort + new URL(request.url).pathname, { method: request.method, headers: Object.fromEntries(request.headers), redirect: "manual" }) },
      durableObjects: {
        STATE_EVENTS: { className: "StateEvents", useSQLite: true },
        WORKSPACE_LISTS: { className: "WorkspaceLists", useSQLite: true },
      },
      queueProducers: { OUTBOX: "state-outbox" },
      queueConsumers: { "state-outbox": { maxBatchTimeout: 0 } },
    }, {
      name: "broker",
      modules: [{ type: "ESModule", path: "broker.mjs", contents: brokerScript }],
      compatibilityDate: "2026-11-18", compatibilityFlags: ["nodejs_compat"],
      bindings: { ENCRYPTION_ROOT: randomBytes(32).toString("hex") },
      serviceBindings: native,
    }],
  }));
  control = (await pool.ready).origin;
  db = await pool.getD1Database("DB");
  storage = await pool.getR2Bucket("STATE");
  for (const file of ["0001_control.sql", "0002_managed_runs.sql", "0003_secret_versions.sql", "0004_runner_pools.sql", "0005_workspace_list_revision.sql", "0006_workspace_lock_metadata.sql", "0007_configuration_versions.sql", "0008_listener_enrollment.sql", "0009_workspace_state.sql", "0010_identity.sql", "0011_tfe_runs.sql", "0012_configured_runs.sql", "0013_run_attempt_logs.sql", "0014_run_pool_eligibility.sql", "0015_configuration_identity_fence.sql", "0016_saved_plans.sql", "0017_pool_list_revision.sql", "0018_deleted_workspaces.sql", "0019_operator_state.sql", "0020_run_events.sql", "0021_configuration_transfers.sql", "0023_auto_apply.sql", "0024_upstream_runner.sql", "0025_restore_history.sql", "0026_operator_receipts.sql", "0027_state_lease_fence.sql", "0028_upstream_artifact_uploads.sql", "0029_unchanged_state.sql", "0030_upstream_artifact_transfers.sql", "0031_rollback_receipts.sql", "0034_workspace_engine_version.sql"]) {
    const schema = await readFile(new URL("migrations/" + file, repo), "utf8");
    for (const statement of schema.trim().split(/\n(?=CREATE|ALTER|DROP)/)) {
      await db.prepare(statement.trim()).run();
    }
  }
  proxy = createServer(async (req, res) => {
    if (outputRequests) outputRequests.push(req.url);
    const proofRequest = req.url.endsWith("/unchanged");
    const sourceRequest = req.url.startsWith("/internal/state-gateway/versions/") && req.url.endsWith("/source");
    const fault = proofRequest ? proofFault : sourceRequest ? sourceFault : req.url.includes("/commit/") ? commitFault : undefined;
    if (fault) { if (proofRequest) proofFault = undefined; else if (sourceRequest) sourceFault = undefined; else commitFault = undefined; }
    if (fault === "before") {
      await faultBefore(req.url);
      res.writeHead(503).end();
      return;
    }
    if (typeof fault === "function") await fault();
    try {
      let forwardedBody;
      if (process.env.TP_CLIENT_BIN_DIR && req.method === "POST" && req.url === "/api/v1/workspaces") {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        forwardedBody = Buffer.concat(chunks);
        const attrs = JSON.parse(forwardedBody.toString()).data?.attributes;
        if (attrs?.name === "provider-new") providerPayloadKeys = Object.keys(attrs).sort();
      }
      const upstream = await fetch(control + req.url, {
        method: req.method, headers: {
          ...Object.fromEntries(Object.entries(req.headers).filter(([key]) => key !== "host")),
          "accept-encoding": "identity",
        },
        ...(["GET", "HEAD"].includes(req.method) ? {} : { body: forwardedBody ?? Readable.toWeb(req), duplex: "half" }),
        redirect: "manual",
      });
      if (process.env.TP_TRACE_REMOTE) console.log("fixture request", req.method, req.url.split("?")[0].replace(/~[^/]+/g, "~[redacted]"),
        [...new URL(req.url, "http://fixture").searchParams.keys()], upstream.status);
      if (fault === "after") {
        await upstream.arrayBuffer();
        res.writeHead(503).end();
        return;
      }
      res.writeHead(upstream.status, Object.fromEntries(upstream.headers));
      if (upstream.body) Readable.fromWeb(upstream.body).pipe(res);
      else res.end();
    } catch (error) {
      console.error("loopback relay:", error.message, error.cause?.code);
      res.writeHead(502).end();
    }
  });
  proxy.listen(proxyPort, "127.0.0.1");
  await once(proxy, "listening");
  gatewayProcess = spawn(gatewayPath, [], {
    env: { ...process.env, TP_CONTROL_URL: proxyOrigin, TP_TRANSFER_TOKEN: gatewayToken,
      TP_LISTEN: "127.0.0.1:" + port, TP_INTERNAL_LISTEN: "127.0.0.1:" + internalPort, TP_ALLOW_LOCAL_HTTP: "true", TP_OPERATOR_STATE_ENABLED: "true" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  gatewayProcess.stderr.pipe(process.stderr);
  for (let i = 0; i < 80; i++) {
    if ((await fetch(transfer + "/healthz").catch(() => null))?.status === 204) return;
    await delay(50);
  }
  throw new Error("Transfer gateway did not start");
}, { timeout: 120_000 });

async function faultBefore(url) {
  const parts = url.split("/");
  const sv = await db.prepare("SELECT workspace_id FROM state_versions WHERE id = ?").bind(parts[3]).first();
  const staged = await pool.getR2Bucket("STAGING");
  const key = sv.workspace_id + "/" + parts[3] + "/" + parts[5] + ".tps";
  const object = await staged.get(key);
  await storage.put(key, object.body, { customMetadata: { sha256: "transfer-crash-fixture" } });
}

after(async () => {
  for (const child of [gatewayProcess, sopsProcess]) {
    if (child?.exitCode === null) {
      child.kill();
      await once(child, "exit");
    }
  }
  if (proxy) {
    proxy.closeAllConnections();
    await new Promise(resolve => proxy.close(resolve));
  }
  await pool?.dispose();
  if (sandbox) await rm(sandbox, { recursive: true, force: true });
});

function request(path, method = "GET", input, token = admin) {
  const headers = token ? { authorization: "Bearer " + token } : {};
  if (input !== undefined) headers["content-type"] = "application/vnd.api+json";
  return fetch(control + path, { method, headers, body: input === undefined ? undefined : JSON.stringify(input) });
}

async function attributes(response, status) {
  const payload = await response.json();
  assert.equal(response.status, status, JSON.stringify(payload));
  return payload.data;
}

async function newWorkspace(name, mode) {
  const response = await request(api + "/organizations/default/workspaces", "POST",
    { data: { attributes: { name, ...(mode ? { "execution-mode": mode } : {}) } } });
  return (await attributes(response, 201)).id;
}

test("migration workspace metadata is preserved and unsupported settings fail", async () => {
  const path = "/api/v1/organizations/default/workspaces";
  const post = attrs => request(path, "POST", { data: { attributes: attrs } });
  const ws = await attributes(await post({name: "migration-metadata", "execution-mode": "local", "engine-version": "1.12.4", "auto-apply-mode": "never", labels: {}}), 201);
  assert.equal(ws.attributes["engine-version"], "1.12.4");
  const read = await attributes(await request("/api/v1/workspaces/" + ws.id), 200);
  assert.equal(read.attributes["terraform-version"], "1.12.4");
  for (const extra of [{labels: {team: "x"}}, {"auto-apply-mode": "always"}, {"execution-mode": "remote", "engine-version": "1.12.4"}, {"engine-version": "1.2.3", "terraform-version": "1.2.4"}]) {
    assert.equal((await post({name: "unsupported-migration", ...extra})).status, 422);
  }
  assert.equal((await request("/api/v1/workspaces/" + ws.id, "PATCH", {data: {attributes: {"execution-mode": "remote"}}})).status, 422);
  assert.equal((await attributes(await request("/api/v1/workspaces/" + ws.id), 200)).attributes["engine-version"], "1.12.4");
});

test("concurrent workspace patches preserve the mode and version invariant", async () => {
  const path = "/api/v1/organizations/default/workspaces";
  const ws = await attributes(await request(path, "POST", {data: {attributes: {name: "patch-race", "execution-mode": "local"}}}), 201);
  const patch = attrs => request("/api/v1/workspaces/" + ws.id, "PATCH", {data: {attributes: attrs}});
  assert.equal((await patch({"engine-version": null})).status, 422);
  assert.equal((await patch({"terraform-version": null})).status, 422);
  for (let i = 0; i < 10; i++) {
    assert.equal((await patch({"execution-mode": "local", "engine-version": "latest"})).status, 200);
    const [pin, remote, unrelated] = await Promise.all([
      patch({"engine-version": "1.12.4"}), patch({"execution-mode": "remote"}), patch({"working-directory": "example"}),
    ]);
    assert.equal(unrelated.status, 200);
    assert([200, 422].includes(pin.status));
    assert([200, 422].includes(remote.status));
    assert(!(pin.status === 200 && remote.status === 200));
    const current = await attributes(await request("/api/v1/workspaces/" + ws.id), 200);
    assert(current.attributes["execution-mode"] === "local" || current.attributes["engine-version"] === "latest");
    if (pin.status === 200) assert.equal(current.attributes["engine-version"], "1.12.4");
  }
});

async function workspaceToken(id) {
  return (await attributes(await request("/api/v1/workspaces/" + id + "/tokens", "POST"), 201)).token;
}

function lock(id, action = "lock", token = admin) {
  return request(api + "/workspaces/" + id + "/actions/" + action, "POST", undefined, token);
}

function fixture(serial, lineage = "test-lineage", extra = "") {
  return JSON.stringify({ version: 4, terraform_version: "1.12.4", serial, lineage, outputs: {}, resources: [], extra });
}

function reserve(id, bytes, serial, lineage = "test-lineage", token = admin) {
  const md5 = createHash("md5").update(bytes).digest("hex");
  return request(api + "/workspaces/" + id + "/state-versions", "POST",
    { data: { type: "state-versions", attributes: { serial, lineage, md5 } } }, token);
}

function upload(version, bytes) {
  return fetch(version.attributes["hosted-state-upload-url"], { method: "PUT", body: bytes });
}

async function current(id, token = admin) {
  return attributes(await request(api + "/workspaces/" + id + "/current-state-version", "GET", undefined, token), 200);
}

test("output collection and reveal enforce separate grants", async () => {
  const ws = await newWorkspace("output-grants", "local");
  const bytes = JSON.stringify({ version: 4, serial: 1, lineage: "test-lineage", resources: [], outputs: {
    "éclair": { value: "bonjour", type: "string" }, big: { value: { nested: "NUMBER_PLACEHOLDER" }, type: ["object", { nested: "number" }] }, untyped: { value: 7 }, greeting: { value: "hello", type: "string" }, token: { value: "secret-value", type: "string", sensitive: true },
  }, padding: "x".repeat(17 * 1024 * 1024) }).replace('"NUMBER_PLACEHOLDER"', "9007199254740993");
  assert.equal((await lock(ws)).status, 200);
  const sv = await attributes(await reserve(ws, bytes, 1), 201);
  assert.equal((await upload(sv, bytes)).status, 200);
  assert.equal((await lock(ws, "unlock")).status, 200);
  const principal = "usr-" + randomBytes(32).toString("hex"), token = "cli." + randomBytes(32).toString("base64url");
  await db.prepare("INSERT INTO identity_principals VALUES (?,?,?,?)").bind(principal, "outputs", principal, null).run();
  await db.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES (?,?,unixepoch()+3600)")
    .bind(createHash("sha256").update(token).digest("hex"), principal).run();
  await db.prepare("INSERT INTO identity_grants VALUES (?,?,?)").bind(principal, ws, "workspace:read").run();
  const collection = api + "/workspaces/" + ws + "/current-state-version-outputs";
  assert.equal((await request(collection, "GET", undefined, token)).status, 403);
  await db.prepare("INSERT INTO identity_grants VALUES (?,?,?)").bind(principal, ws, "state:read-metadata").run();
  const response = await request(collection, "GET", undefined, token);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  assert.ok(!text.includes("secret-value"));
  assert.ok(text.includes("9007199254740993"), "number lexemes must survive output serialization");
  const outputs = JSON.parse(text).data;
  assert.equal(outputs.find(o => o.attributes.name === "greeting").attributes.value, "hello");
  assert.equal(outputs.find(o => o.attributes.name === "untyped").attributes["detailed-type"], null);
  const pagination = await (await request(collection + "?page[number]=2", "GET", undefined, token)).json();
  assert.equal(pagination.meta.pagination["current-page"], 1);
  assert.equal(pagination.meta.pagination["total-pages"], 1);
  const secret = outputs.find(o => o.attributes.name === "token");
  assert.ok(!("value" in secret.attributes));
  assert.equal(secret.attributes["detailed-type"], "string");
  assert.equal((await request(api + "/state-version-outputs/" + secret.id, "GET", undefined, token)).status, 403);
  await db.prepare("INSERT INTO identity_grants VALUES (?,?,?)").bind(principal, ws, "state:read").run();
  const reveal = await attributes(await request(api + "/state-version-outputs/" + secret.id, "GET", undefined, token), 200);
  assert.equal(reveal.attributes.value, "secret-value");
  const unicode = outputs.find(o => o.attributes.name === "éclair");
  assert.equal((await attributes(await request(api + "/state-version-outputs/" + encodeURIComponent(unicode.id), "GET", undefined, token), 200)).attributes.value, "bonjour");
  const row = await db.prepare("SELECT object_key FROM state_versions WHERE id=?").bind(sv.id).first();
  const encrypted = new Uint8Array(await (await storage.get(row.object_key)).arrayBuffer());
  const corrupted = encrypted.slice(); corrupted[corrupted.length - 1] ^= 1;
  await storage.put(row.object_key, corrupted);
  assert.equal((await request(collection, "GET", undefined, token)).status, 503);
  await storage.put(row.object_key, encrypted.subarray(0, encrypted.length - 1));
  assert.equal((await request(collection, "GET", undefined, token)).status, 503);
});

test("pinned provider and MCP workflow probes", { skip: !process.env.TP_CLIENT_BIN_DIR }, async () => {
  assert.ok(process.env.TP_TOFU_BIN, "set TP_TOFU_BIN to the OpenTofu executable");
  const principal = "usr-" + randomBytes(32).toString("hex"), token = "cli." + randomBytes(32).toString("base64url");
  await db.prepare("INSERT INTO identity_principals VALUES (?,?,?,?)").bind(principal, "provider", principal, null).run();
  await db.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES (?,?,unixepoch()+3600)")
    .bind(createHash("sha256").update(token).digest("hex"), principal).run();
  const importedID = await newWorkspace("provider-probe", "local");
  const { probeClients } = await import("./provider-mcp-probe.mjs");
  const result = await probeClients({ root: sandbox, host: "http://127.0.0.1:" + proxy.address().port, token: admin,
    deniedToken: token, importedID, bin: process.env.TP_CLIENT_BIN_DIR, tofu: process.env.TP_TOFU_BIN });
  result.provider.create_attribute_names = providerPayloadKeys;
  console.log("CLIENT_PROBE_RESULT " + JSON.stringify(result));
  assert.ok(result.mcp.tools_list && result.mcp.create && result.mcp.list && result.mcp.read && result.mcp.denied, "MCP catalog, workspace responses, or denial failed");
  assert.ok(result.provider.schema, "provider schema unavailable");
  for (const stage of ["apply", "import", "refresh", "data_source", "update", "destroy"]) assert.equal(result.provider[stage], "passed", stage);
});

test("native consumer lookup is scoped, paginated, and read-only", async () => {
  const first = await newWorkspace("consumer-scope-a", "local");
  const second = await newWorkspace("consumer-scope-b", "local");
  const principal = "usr-" + randomBytes(32).toString("hex"), token = "cli." + randomBytes(32).toString("base64url");
  await db.prepare("INSERT INTO identity_principals VALUES (?,?,?,?)").bind(principal, "consumer", principal, null).run();
  await db.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES (?,?,unixepoch()+3600)")
    .bind(createHash("sha256").update(token).digest("hex"), principal).run();
  await db.prepare("INSERT INTO identity_grants VALUES (?, ?, ?)").bind(principal, first, "state:read-metadata").run();
  const path = "/api/v1/workspaces/" + first + "/remote-state-consumers";
  const result = await request(path + "?filter[remote-state-consumer][type]=inbound&page[size]=5&page[number]=2", "GET", undefined, token);
  assert.deepEqual(await result.json(), { data: [], meta: { pagination: { "current-page": 2, "page-size": 5, "total-count": 0, "total-pages": 0 } } });
  assert.equal(result.status, 200);
  assert.equal((await request(path + "?filter[remote-state-consumer][type]=bad", "GET", undefined, token)).status, 422);
  assert.equal((await request("/api/v1/workspaces/" + second + "/remote-state-consumers", "GET", undefined, token)).status, 404);
  assert.equal((await request(path, "POST", { data: {} }, admin)).status, 404);
  assert.equal((await request(path, "PUT", { data: [] }, token)).status, 403);
  assert.equal((await request(path, "PUT", { data: [{ id: second, type: "workspaces" }] }, admin)).status, 422);
  assert.equal((await request(path, "PUT", { data: [] }, admin)).status, 200);
  await db.prepare("DELETE FROM identity_grants WHERE principal_id = ? AND workspace_id = ?").bind(principal, first).run();
  await db.prepare("INSERT INTO identity_grants VALUES (?, ?, ?)").bind(principal, first, "workspace:read").run();
  assert.equal((await request(path, "GET", undefined, token)).status, 403);
  await db.prepare("INSERT INTO identity_grants VALUES (?, ?, ?)").bind(principal, first, "state:read").run();
  assert.equal((await request(path, "GET", undefined, token)).status, 200);
  const remote = await newWorkspace("consumer-remote", "remote");
  assert.equal((await request("/api/v1/workspaces/" + remote, "PATCH", { data: { attributes: { "plan-apply-enabled": false } } })).status, 422);
  for (const [key, value] of Object.entries({ "resource-cpu": "2", "resource-memory": "4Gi", "execution-backend": "tofu", "ansible-collections": [{ name: "x" }], "debug-mode": true })) {
    const response = await request("/api/v1/workspaces/" + first, "PATCH", { data: { attributes: { [key]: value } } });
    assert.equal(response.status, 422, key);
  }
});

test("release Go SDK exercises native workspace lifecycle and scoped denial", { skip: !process.env.TP_PINNED_SDK }, async () => {
  const principal = "usr-" + randomBytes(32).toString("hex"), token = "cli." + randomBytes(32).toString("base64url");
  await db.prepare("INSERT INTO identity_principals VALUES (?,?,?,?)").bind(principal, "provider", principal, null).run();
  await db.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES (?,?,unixepoch()+3600)")
    .bind(createHash("sha256").update(token).digest("hex"), principal).run();
  const limited = await newWorkspace("sdk-limited", "local");
  await db.prepare("INSERT INTO identity_grants VALUES (?, ?, ?)").bind(principal, limited, "workspace:write").run();
  const sdkSource = process.env.TP_PINNED_SDK;
  assert.ok(sdkSource, "set TP_PINNED_SDK to the pinned release go-terrapod directory");
  const dir = join(sandbox, "sdk-client");
  await (await import("node:fs/promises")).mkdir(dir);
  await writeFile(join(dir, "go.mod"), `module fixture\n\ngo 1.26.11\n\nrequire github.com/mattrobinsonsre/terrapod/go-terrapod v0.0.0\nreplace github.com/mattrobinsonsre/terrapod/go-terrapod => ${sdkSource}\n`);
  await writeFile(join(dir, "main.go"), await readFile(new URL("test/sdk-client.go", repo)));
  const result = await run("go", ["run", "-ldflags", "-X github.com/mattrobinsonsre/terrapod/go-terrapod.SDKVersion=2.0.0-beta.7", "."], {
    cwd: dir, env: { ...process.env, GOWORK: "off", GOCACHE: join(sandbox, "go-cache"), SDK_BASE: "http://127.0.0.1:" + proxy.address().port, SDK_TOKEN: admin, SDK_DENIED_TOKEN: token }, timeout: 120000,
  });
  assert.match(result.stdout, /SDK lifecycle passed/);
});

test("workspace pagination preserves the full list and scopes counts to the caller", async () => {
  const ids = [];
  for (let index = 0; index < 103; index++) {
    ids.push(await newWorkspace("page-case-" + String(index).padStart(3, "0")));
  }
  const list = api + "/organizations/default/workspaces?search%5Bname%5D=page-case-";
  const all = await (await request(list)).json();
  assert.equal(all.data.length, 103);
  assert.equal(all.meta.pagination["total-count"], 103);
  const second = await (await request(list + "&page%5Bsize%5D=50&page%5Bnumber%5D=2")).json();
  assert.equal(second.data.length, 50);
  assert.equal(second.meta.pagination["current-page"], 2);
  assert.equal(second.meta.pagination["total-pages"], 3);
  assert.equal(second.data[0].id, ids[50]);
  const last = await (await request(list + "&page%5Bsize%5D=50&page%5Bnumber%5D=3")).json();
  assert.equal(last.data.length, 3);
  const token = await workspaceToken(ids[50]);
  const scoped = await (await request(list + "&page%5Bsize%5D=50", "GET", undefined, token)).json();
  assert.deepEqual(scoped.data.map(item => item.id), [ids[50]]);
  assert.equal(scoped.meta.pagination["total-count"], 1);
});

test("workspace pagination covers a 10000-workspace estate", {
  skip: process.env.TP_SCALE_TEST !== "1", timeout: 180_000,
}, async () => {
  const expected = new Set();
  for (let batch = 0; batch < 200; batch++) {
    const statements = [];
    for (let index = 0; index < 50; index++) {
      const id = "ws-" + crypto.randomUUID();
      const name = "scale-case-" + String(batch * 50 + index).padStart(5, "0");
      expected.add(id);
      statements.push(db.prepare("INSERT INTO workspaces (id, name, execution_mode, created_at) VALUES (?, ?, 'remote', ?)")
        .bind(id, name, Math.floor(Date.now() / 1000)));
    }
    await db.batch(statements);
  }
  const received = new Set();
  const base = api + "/organizations/default/workspaces?search%5Bname%5D=scale-case-&page%5Bsize%5D=100";
  for (let page = 1; page <= 100; page++) {
    const response = await request(base + "&page%5Bnumber%5D=" + page);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.meta.pagination["total-count"], 10000);
    assert.equal(result.data.length, 100);
    for (const item of result.data) {
      assert.equal(received.has(item.id), false);
      received.add(item.id);
    }
  }
  assert.deepEqual(received, expected);
  const deadline = Date.now() + 30_000;
  const counts = await Promise.all(Array.from({ length: 32 }, async (_, client) => {
    let count = 0;
    while (Date.now() < deadline) {
      const page = (client + count) % 100 + 1;
      const response = await request(base + "&page%5Bnumber%5D=" + page);
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.meta.pagination["total-count"], 10000);
      assert.equal(result.data.length, 100);
      count++;
    }
    return count;
  }));
  assert.ok(counts.every(count => count > 0));
  const hot = await newWorkspace("scale-hot-workspace", "local");
  const tokens = await Promise.all(Array.from({ length: 32 }, () => workspaceToken(hot)));
  const locks = await Promise.all(tokens.map(token => lock(hot, "lock", token)));
  assert.equal(locks.filter(response => response.status === 200).length, 1);
  assert.equal(locks.filter(response => response.status === 409).length, 31);
  console.log(JSON.stringify({ check: "local-scale", clients: counts.length,
    requests: counts.reduce((sum, count) => sum + count, 0), seconds: 30 }));
});

test("workspace rename preserves execution mode and refuses duplicate names", async () => {
  const workspace = await newWorkspace("rename-original", "local");
  await newWorkspace("rename-occupied", "local");
  const path = api + "/workspaces/" + workspace;
  const filtered = api + "/organizations/default/workspaces?search%5Bname%5D=rename-original&page%5Bsize%5D=20";
  assert.equal((await (await request(filtered)).json()).data.length, 1);
  const duplicate = await request(path, "PATCH", { data: { attributes: { name: "rename-occupied" } } });
  assert.equal(duplicate.status, 422);
  const renamed = await attributes(await request(path, "PATCH", { data: { attributes: { name: "rename-updated" } } }), 200);
  assert.equal(renamed.attributes.name, "rename-updated");
  assert.equal(renamed.attributes["execution-mode"], "local");
  assert.equal((await (await request(filtered)).json()).data.length, 0);
  assert.equal((await request(api + "/organizations/default/workspaces/rename-original")).status, 404);
  assert.equal((await attributes(await request(api + "/organizations/default/workspaces/rename-updated"), 200)).id, workspace);
  assert.equal((await lock(workspace)).status, 200);
  assert.equal((await request(path, "PATCH", { data: { attributes: { "execution-mode": "remote" } } })).status, 409);
  assert.equal((await lock(workspace, "unlock")).status, 200);
});

test("TFE agent workspaces preserve a safe working directory", async () => {
  const created = await attributes(await request(api + "/organizations/default/workspaces", "POST", {
    data: { attributes: { name: "directory-test", "execution-mode": "agent", "working-directory": " /infra/prod/ " } },
  }), 201);
  assert.equal(created.attributes["execution-mode"], "agent");
  assert.equal(created.attributes["working-directory"], "infra/prod");
  const native = await attributes(await request("/api/v1/workspaces/" + created.id), 200);
  assert.equal(native.attributes["execution-mode"], "remote");
  assert.equal((await request(api + "/workspaces/" + created.id, "PATCH", {
    data: { attributes: { "working-directory": "../../escape" } },
  })).status, 422);
  const changed = await attributes(await request(api + "/workspaces/" + created.id, "PATCH", {
    data: { attributes: { "working-directory": "modules/new" } },
  }), 200);
  assert.equal(changed.attributes["working-directory"], "modules/new");
});

test("workspace pool assignment supports create, patch, scoped reads and cache invalidation", async () => {
  const pools = ["apool-" + crypto.randomUUID(), "apool-" + crypto.randomUUID()];
  for (let i = 0; i < pools.length; i++) {
    await db.prepare("INSERT INTO listener_pools VALUES (?, ?, 'default', unixepoch())")
      .bind(pools[i], "workspace-fixture-pool-" + i).run();
  }
  const base = api + "/organizations/default/workspaces";
  const created = await attributes(await request(base, "POST", { data: { attributes: {
    name: "pool-fixture", "agent-pool-ids": pools,
  } } }), 201);
  const workspace = created.id;
  assert.deepEqual(created.attributes["agent-pool-ids"], pools);
  const path = api + "/workspaces/" + workspace;
  assert.deepEqual((await attributes(await request(path), 200)).attributes["agent-pool-ids"], pools);
  const list = base + "?search%5Bname%5D=pool-fixture&page%5Bsize%5D=10";
  assert.deepEqual((await (await request(list)).json()).data[0].attributes["agent-pool-ids"], pools);
  const updated = await attributes(await request(path, "PATCH", { data: { attributes: {
    "agent-pool-ids": [pools[1]],
  } } }), 200);
  assert.deepEqual(updated.attributes["agent-pool-ids"], [pools[1]]);
  assert.deepEqual((await (await request(list)).json()).data[0].attributes["agent-pool-ids"], [pools[1]]);
  const other = await newWorkspace("pool-other");
  const token = await workspaceToken(other);
  assert.equal((await request(path, "GET", undefined, token)).status, 404);
  assert.equal((await request(path, "PATCH", { data: { attributes: { "agent-pool-ids": [] } } }, token)).status, 404);
  const cleared = await attributes(await request(path, "PATCH", { data: { attributes: { "agent-pool-ids": [] } } }), 200);
  assert.deepEqual(cleared.attributes["agent-pool-ids"], []);
  assert.deepEqual((await (await request(list)).json()).data[0].attributes["agent-pool-ids"], []);
});

test("replayed and reordered state notifications retain the latest serial", async () => {
  const workspace = await newWorkspace("state-event-replay", "local");
  assert.equal((await lock(workspace)).status, 200);
  const versions = [];
  for (const serial of [1, 2]) {
    const bytes = fixture(serial);
    const version = await attributes(await reserve(workspace, bytes, serial), 201);
    assert.equal((await upload(version, bytes)).status, 200);
    versions.push(version);
  }
  const outbox = await db.prepare(
    "SELECT o.id, o.workspace_id, o.kind, o.created_at, s.serial FROM outbox o JOIN state_versions s ON s.id = o.id WHERE o.workspace_id = ? ORDER BY s.serial",
  ).bind(workspace).all();
  assert.equal(outbox.results.length, 2);
  const queue = await pool.getQueueProducer("OUTBOX");
  await queue.send(outbox.results[1]);
  await queue.send(outbox.results[0]);
  await queue.send(outbox.results[1]);
  const path = "/api/v1/workspaces/" + workspace + "/state-events";
  let latest;
  for (let attempt = 0; attempt < 100; attempt++) {
    latest = (await (await request(path)).json()).event;
    const pending = await db.prepare("SELECT count(*) AS count FROM outbox WHERE workspace_id = ? AND delivered_at IS NULL")
      .bind(workspace).first();
    if (latest?.id === versions[1].id && pending.count === 0) break;
    await delay(100);
  }
  assert.equal(latest?.id, versions[1].id);
  assert.equal(latest?.serial, 2);
  const events = await pool.getDurableObjectNamespace("STATE_EVENTS");
  const receiver = events.get(events.idFromName(workspace));
  assert.equal((await receiver.fetch("https://events/event", {
    method: "POST", body: JSON.stringify(outbox.results[0]),
  })).status, 204);
  latest = (await (await request(path)).json()).event;
  assert.equal(latest.id, versions[1].id);
  const pending = await db.prepare("SELECT count(*) AS count FROM outbox WHERE workspace_id = ? AND delivered_at IS NULL")
    .bind(workspace).first();
  assert.equal(pending.count, 0);
});

test("workspace locks retain their reason and enforce ownership", async () => {
  const workspace = await newWorkspace("lock-metadata", "local");
  const owner = await workspaceToken(workspace);
  const other = await workspaceToken(workspace);
  const actions = api + "/workspaces/" + workspace + "/actions/";
  const held = await attributes(await request(actions + "lock", "POST", {
    ID: "fixture-lock", Info: "  reviewed test  ", Operation: "plan",
  }, owner), 200);
  assert.equal(held.attributes["lock-reason"], "reviewed test");
  assert.ok(held.attributes["locked-by"]);
  assert.equal((await request(actions + "unlock", "POST", undefined, other)).status, 409);
  assert.equal((await request(actions + "force-unlock", "POST", undefined, other)).status, 403);
  const released = await attributes(await request(actions + "unlock", "POST", undefined, owner), 200);
  assert.equal(released.attributes["lock-reason"], null);
  assert.equal(released.attributes["locked-by"], null);
  assert.equal((await request(actions + "force-unlock", "POST")).status, 200);
});

test("identity grants scope workspace lists and reject unauthorized operations", async () => {
  const one = await newWorkspace("identity-one", "local"), two = await newWorkspace("identity-two", "local");
  const hidden = await newWorkspace("identity-hidden", "local");
  const principal = "usr-" + randomBytes(32).toString("hex"), token = "cli." + randomBytes(32).toString("base64url");
  await db.prepare("INSERT INTO identity_principals VALUES (?,?,?,?)").bind(principal, "provider", "subject", null).run();
  await db.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES (?,?,unixepoch()+3600)")
    .bind(createHash("sha256").update(token).digest("hex"), principal).run();
  const grant = ws => "/api/v1/identities/" + principal + "/workspaces/" + ws + "/capabilities";
  assert.equal((await request(grant(one), "PUT", { capabilities: ["workspace:read"] }, token)).status, 403);
  assert.equal((await request(grant(one), "PUT", { capabilities: ["workspace:read", "state:read"] })).status, 200);
  assert.equal((await request(grant(two), "PUT", { capabilities: ["workspace:read"] })).status, 200);
  assert.equal((await request(grant(hidden), "PUT", { capabilities: ["admin"] })).status, 422);
  const listed = await (await request(api + "/organizations/default/workspaces?search%5Bname%5D=identity-", "GET", undefined, token)).json();
  assert.deepEqual(new Set(listed.data.map(item => item.id)), new Set([one, two]));
  assert.equal(listed.meta.pagination["total-count"], 2);
  assert.equal((await request(api + "/workspaces/" + hidden, "GET", undefined, token)).status, 404);
  assert.equal((await request(api + "/workspaces/" + two + "/current-state-version", "GET", undefined, token)).status, 403);
  assert.equal((await request(api + "/workspaces/" + one + "/configuration-versions", "POST", {}, token)).status, 403);
  assert.equal((await lock(one, "lock", token)).status, 403);
  assert.equal((await request(grant(one), "PUT", { capabilities: [] })).status, 200);
  assert.equal((await request(api + "/workspaces/" + one, "GET", undefined, token)).status, 404);
});

test("identity can create and cancel TFE runs only with the assigned permissions", async () => {
  const workspace = await newWorkspace("identity-tfe-run");
  const principal = "usr-" + randomBytes(32).toString("hex"), token = "cli." + randomBytes(32).toString("base64url");
  await db.prepare("INSERT INTO identity_principals VALUES (?,?,?,?)").bind(principal, "provider", "run-subject", null).run();
  await db.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES (?,?,unixepoch()+3600)")
    .bind(createHash("sha256").update(token).digest("hex"), principal).run();
  const grant = "/api/v1/identities/" + principal + "/workspaces/" + workspace + "/capabilities";
  const caps = ["workspace:read", "run:plan", "run:read"];
  assert.equal((await request(grant, "PUT", { capabilities: caps })).status, 200);
  const config = await attributes(await request(api + "/workspaces/" + workspace + "/configuration-versions", "POST", {
    data: { type: "configuration-versions", attributes: { "auto-queue-runs": false } },
  }), 201);
  assert.equal((await fetch(config.attributes["upload-url"], { method: "PUT", body: "fixture archive" })).status, 200);
  const payload = { data: { type: "runs", attributes: {}, relationships: {
    workspace: { data: { type: "workspaces", id: workspace } },
    "configuration-version": { data: { type: "configuration-versions", id: config.id } },
  } } };
  const run = await attributes(await request(api + "/runs", "POST", payload, token), 201);
  assert.equal((await request(api + "/runs/" + run.id + "/actions/cancel", "POST", {}, token)).status, 403);
  assert.equal((await request(grant, "PUT", { capabilities: [...caps, "run:cancel"] })).status, 200);
  assert.equal((await request(api + "/runs/" + run.id + "/actions/cancel", "POST", {}, token)).status, 200);
});

test("identity configuration upload requires an active scoped grant and token", async () => {
  const workspace = await newWorkspace("identity-config-upload");
  const principal = "usr-" + randomBytes(32).toString("hex"), token = "cli." + randomBytes(32).toString("base64url");
  await db.prepare("INSERT INTO identity_principals VALUES (?,?,?,?)").bind(principal, "provider", "config-subject", null).run();
  await db.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES (?,?,unixepoch()+3600)")
    .bind(createHash("sha256").update(token).digest("hex"), principal).run();
  const grant = "/api/v1/identities/" + principal + "/workspaces/" + workspace + "/capabilities";
  assert.equal((await request(grant, "PUT", { capabilities: ["workspace:read", "config:upload"] })).status, 200);
  const config = await attributes(await request(api + "/workspaces/" + workspace + "/configuration-versions", "POST", {
    data: { type: "configuration-versions", attributes: { "auto-queue-runs": false } },
  }, token), 201);
  assert.equal((await fetch(config.attributes["upload-url"], { method: "PUT", body: "fixture archive" })).status, 200);
  assert.equal((await request(api + "/configuration-versions/" + config.id, "GET", undefined, token)).status, 403);
});

test("revoking an identity grant after encrypted staging fences the state commit", async () => {
  const workspace = await newWorkspace("identity-revocation", "local");
  const principal = "usr-" + randomBytes(32).toString("hex"), token = "cli." + randomBytes(32).toString("base64url");
  await db.prepare("INSERT INTO identity_principals VALUES (?,?,?,?)").bind(principal, "provider", "revoked-subject", null).run();
  await db.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES (?,?,unixepoch()+3600)")
    .bind(createHash("sha256").update(token).digest("hex"), principal).run();
  const grant = "/api/v1/identities/" + principal + "/workspaces/" + workspace + "/capabilities";
  const initial = ["workspace:read", "workspace:lock", "state:write", "state:read"];
  assert.equal((await request(grant, "PUT", { capabilities: initial })).status, 200);
  assert.equal((await lock(workspace, "lock", token)).status, 200);
  const bytes = fixture(1), pending = await attributes(await reserve(workspace, bytes, 1, "test-lineage", token), 201);
  commitFault = async () => {
    assert.equal((await request(grant, "PUT", { capabilities: ["workspace:read", "workspace:lock", "state:read"] })).status, 200);
  };
  assert.equal((await upload(pending, bytes)).status, 409);
  assert.equal((await request(api + "/workspaces/" + workspace + "/current-state-version", "GET", undefined, token)).status, 404);
  const stored = await db.prepare("SELECT committed_at FROM state_versions WHERE id = ?").bind(pending.id).first();
  assert.equal(stored.committed_at, null);
});

test("revoking an identity token after encrypted staging fences the state commit", async () => {
  const workspace = await newWorkspace("identity-token-revocation", "local");
  const principal = "usr-" + randomBytes(32).toString("hex"), token = "cli." + randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(token).digest("hex");
  await db.prepare("INSERT INTO identity_principals VALUES (?,?,?,?)").bind(principal, "provider", "token-revoked-subject", null).run();
  await db.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES (?,?,unixepoch()+3600)")
    .bind(tokenHash, principal).run();
  const grant = "/api/v1/identities/" + principal + "/workspaces/" + workspace + "/capabilities";
  assert.equal((await request(grant, "PUT", { capabilities: ["workspace:read", "workspace:lock", "state:write"] })).status, 200);
  assert.equal((await lock(workspace, "lock", token)).status, 200);
  const bytes = fixture(1), pending = await attributes(await reserve(workspace, bytes, 1, "test-lineage", token), 201);
  commitFault = async () => {
    await db.prepare("UPDATE identity_tokens SET revoked_at = unixepoch() WHERE token_hash = ?").bind(tokenHash).run();
  };
  assert.equal((await upload(pending, bytes)).status, 409);
  const stored = await db.prepare("SELECT committed_at FROM state_versions WHERE id = ?").bind(pending.id).first();
  assert.equal(stored.committed_at, null);
});

test("operator reservations commit through the encrypted gateway and reject revoked identities", async () => {
  const code = await bundle("src/operator-state.ts");
  const { previewOperatorState, reserveOperatorState } = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
  const workspace = await newWorkspace("operator-commit");
  const principal = "usr-" + randomBytes(32).toString("hex"), raw = "cli." + randomBytes(32).toString("base64url");
  const tokenHash = createHash("sha256").update(raw).digest("hex");
  await db.prepare("INSERT INTO identity_principals VALUES (?,?,?,?)").bind(principal, "provider", "operator-subject", null).run();
  await db.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES (?,?,unixepoch()+3600)")
    .bind(tokenHash, principal).run();
  const grant = "/api/v1/identities/" + principal + "/workspaces/" + workspace + "/capabilities";
  assert.equal((await request(grant, "PUT", { capabilities: ["workspace:read", "state:read", "state:write"] })).status, 200);
  async function pending() {
    const preview = await previewOperatorState({ DB: db }, workspace, null);
    const bytes = fixture(preview.nextSerial);
    const version = await reserveOperatorState({ DB: db }, { id: principal, tokenHash, administrator: false }, {
      workspace, expectedVersion: preview.currentVersion, sourceVersion: null, serial: preview.nextSerial,
      lineage: "test-lineage", md5: createHash("md5").update(bytes).digest("hex"), reason: "Reviewed fixture", kind: "manual",
    });
    const row = await db.prepare("SELECT grant_expires FROM state_versions WHERE id = ?").bind(version).first();
    const signature = createHmac("sha256", grantKey).update(["upload", version, row.grant_expires].join("\n")).digest("base64url");
    const uploadURL = transfer + "/api/tfe/v2/state-versions/" + version + "/content?token=" + row.grant_expires + "." + signature;
    return { bytes, version, uploadURL };
  }
  const first = await pending();
  assert.equal((await fetch(first.uploadURL, { method: "PUT", body: first.bytes })).status, 200);
  assert.equal((await current(workspace)).id, first.version);
  const second = await pending();
  commitFault = async () => {
    await db.prepare("UPDATE identity_tokens SET revoked_at = unixepoch() WHERE token_hash = ?").bind(tokenHash).run();
  };
  assert.equal((await fetch(second.uploadURL, { method: "PUT", body: second.bytes })).status, 409);
  assert.equal((await current(workspace)).id, first.version);
  assert.equal((await db.prepare("SELECT committed_at FROM state_versions WHERE id = ?").bind(second.version).first()).committed_at, null);
});

test("fixed-host manual gateway encrypts staging and converges after a lost commit response", async () => {
  const workspace = await newWorkspace("fixed-manual-gateway");
  const path = transfer + "/api/v1/workspaces/" + workspace + "/state-versions/actions/upload";
  const send = value => fetch(path, { method: "POST", headers: { authorization: "Bearer " + admin }, body: value });
  const first = fixture(1, "test-lineage", "manual-secret");
  commitFault = async () => {
    const transferRow = await db.prepare("SELECT t.id,s.id AS version_id FROM transfers t JOIN state_versions s ON s.id=t.version_id WHERE s.workspace_id=? ORDER BY s.created_at DESC LIMIT 1").bind(workspace).first();
    const stage = await pool.getR2Bucket("STAGING");
    const list = await stage.list();
    const object = list.objects.find(item => item.key.includes(transferRow.id));
    assert.ok(object, "encrypted staging object exists before commit");
    const bytes = Buffer.from(await (await stage.get(object.key)).arrayBuffer());
    assert.equal(bytes.subarray(0, 8).toString(), "TPSTATE1");
    assert.equal(bytes.includes(Buffer.from("manual-secret")), false);
  };
  assert.equal((await send(first)).status, 201);
  const second = fixture(1, "test-lineage", "different");
  commitFault = "after";
  assert.equal((await send(second)).status, 503);
  const committed = await current(workspace);
  const retried = await send(second);
  assert.equal(retried.status, 201, await retried.clone().text());
  assert.equal((await retried.json()).data.id, committed.id);
  const count = await db.prepare("SELECT count(*) AS n FROM state_versions WHERE workspace_id=? AND committed_at IS NOT NULL").bind(workspace).first();
  assert.equal(count.n, 2);
});

test("fixed-host manual state rejects grant and token revocation after encrypted staging", async () => {
  for (const revoked of ["grant", "token"]) {
    const workspace = await newWorkspace("fixed-manual-revoke-" + revoked);
    const principal = "usr-" + randomBytes(32).toString("hex"), token = "cli." + randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    await db.prepare("INSERT INTO identity_principals VALUES (?,?,?,?)").bind(principal, "fixture", revoked, null).run();
    await db.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES (?,?,unixepoch()+3600)").bind(tokenHash, principal).run();
    const grant = "/api/v1/identities/" + principal + "/workspaces/" + workspace + "/capabilities";
    assert.equal((await request(grant, "PUT", { capabilities: ["workspace:read", "state:write"] })).status, 200);
    commitFault = async () => {
      if (revoked === "grant") await db.prepare("DELETE FROM identity_grants WHERE principal_id=? AND workspace_id=? AND capability='state:write'").bind(principal, workspace).run();
      else await db.prepare("UPDATE identity_tokens SET revoked_at=unixepoch() WHERE token_hash=?").bind(tokenHash).run();
    };
    const response = await fetch(transfer + "/api/v1/workspaces/" + workspace + "/state-versions/actions/upload", {
      method: "POST", headers: { authorization: "Bearer " + token }, body: fixture(1),
    });
    assert.equal(response.status, 409);
    const row = await db.prepare("SELECT latest_version FROM workspaces WHERE id=?").bind(workspace).first();
    assert.equal(row.latest_version, null);
  }
});

test("historical state deletion revokes old download grants and protects current state", async () => {
  const workspace = await newWorkspace("delete-historical-state", "local");
  assert.equal((await lock(workspace)).status, 200);
  const versions = [];
  for (const serial of [0, 1]) {
    const bytes = fixture(serial);
    const pending = await attributes(await reserve(workspace, bytes, serial), 201);
    assert.equal((await upload(pending, bytes)).status, 200);
    versions.push(await current(workspace));
  }
  const oldURL = versions[0].attributes["hosted-state-download-url"];
  assert.equal((await request("/api/v1/state-versions/" + versions[1].id + "/manage", "DELETE")).status, 409);
  assert.equal((await request("/api/v1/state-versions/" + versions[0].id + "/manage", "DELETE")).status, 204);
  assert.equal((await fetch(oldURL)).status, 404);
  const history = await (await request(api + "/workspaces/" + workspace + "/state-versions")).json();
  assert.deepEqual(history.data.map(version => version.id), [versions[1].id]);
  assert.equal((await lock(workspace, "unlock")).status, 200);
});

test("rollback streams and encrypts a fresh version, preserves history and converges after lost commit response", async () => {
  const ws = await newWorkspace("rollback-integration", "local");
  const other = await newWorkspace("rollback-other", "local");
  const otherToken = await workspaceToken(other);
  assert.equal((await lock(ws)).status, 200);
  const versions = [];
  for (const serial of [0, 1]) {
    const bytes = fixture(serial, "rollback-lineage", "snapshot-" + serial);
    const pending = await attributes(await reserve(ws, bytes, serial, "rollback-lineage"), 201);
    assert.equal((await upload(pending, bytes)).status, 200);
    versions.push(await current(ws));
  }
  const path = "/api/v1/state-versions/" + versions[0].id + "/actions/rollback";
  assert.equal((await request(path, "POST", undefined, otherToken)).status, 404);
  const rollback = () => request(path, "POST");
  assert.equal((await rollback()).status, 409, "active lock blocks rollback");
  assert.equal((await lock(ws, "unlock")).status, 200);
  commitFault = "after";
  assert.equal((await rollback()).status, 503);
  const committed = await current(ws);
  assert.notEqual(committed.id, versions[1].id);
  const receipt = await attributes(await rollback(), 201);
  assert.equal(receipt.id, committed.id);
  const snapshot = await (await fetch(receipt.attributes["hosted-state-download-url"])).json();
  assert.equal(snapshot.serial, 2);
  assert.equal(snapshot.extra, "snapshot-0");
  const history = await (await request(api + "/workspaces/" + ws + "/state-versions")).json();
  assert.equal(history.data.length, 3);
  assert.ok(versions.every(v => history.data.some(x => x.id === v.id)));
  const row = await db.prepare("SELECT object_key,operator_source FROM state_versions WHERE id=?").bind(receipt.id).first();
  assert.equal(row.operator_source, versions[0].id);
  const stored = Buffer.from(await (await storage.get(row.object_key)).arrayBuffer());
  assert.equal(stored.subarray(0, 8).toString(), "TPSTATE1");
  assert.equal(stored.includes(Buffer.from("snapshot-0")), false);
});

test("write-only identities cannot read historical state through rollback or receive download grants", async () => {
  const ws = await newWorkspace("rollback-write-only", "local");
  assert.equal((await lock(ws)).status, 200);
  const bytes = fixture(0, "rollback-write-only", "historical-secret");
  const pending = await attributes(await reserve(ws, bytes, 0, "rollback-write-only"), 201);
  assert.equal((await upload(pending, bytes)).status, 200);
  const baseline = await current(ws);
  assert.equal((await lock(ws, "unlock")).status, 200);
  const principal = "usr-" + randomBytes(32).toString("hex"), token = "cli." + randomBytes(32).toString("base64url");
  await db.prepare("INSERT INTO identity_principals VALUES (?,?,?,?)").bind(principal, "fixture", "rollback-write-only", null).run();
  await db.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES (?,?,unixepoch()+3600)")
    .bind(createHash("sha256").update(token).digest("hex"), principal).run();
  await db.prepare("INSERT INTO identity_grants VALUES (?,?,?)").bind(principal, ws, "state:write").run();
  assert.equal((await request("/api/tfe/v2/state-versions/" + baseline.id + "/download", "GET", undefined, token)).status, 403);
  assert.equal((await request("/api/v1/state-versions/" + baseline.id + "/actions/rollback", "POST", undefined, token)).status, 403);
  assert.equal((await current(ws)).id, baseline.id);
  const manual = await fetch(transfer + "/api/v1/workspaces/" + ws + "/state-versions/actions/upload", {
    method: "POST", headers: { authorization: "Bearer " + token }, body: fixture(1, "rollback-write-only", "own-input"),
  });
  assert.equal(manual.status, 201, await manual.clone().text());
  assert.equal((await manual.json()).data.attributes["hosted-state-download-url"], null);
});

test("rollback rejects revoked read, write and token authorization after encrypted staging", async () => {
  for (const revoked of ["state:write", "state:read", "token"]) {
    const ws = await newWorkspace("rollback-revocation-" + revoked.replace(":", "-"), "local");
    assert.equal((await lock(ws)).status, 200);
    const bytes = fixture(0, "rollback-revocation", "protected");
    const pending = await attributes(await reserve(ws, bytes, 0, "rollback-revocation"), 201);
    assert.equal((await upload(pending, bytes)).status, 200);
    const baseline = await current(ws);
    assert.equal((await lock(ws, "unlock")).status, 200);
    const principal = "usr-" + randomBytes(32).toString("hex"), token = "cli." + randomBytes(32).toString("base64url");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    await db.prepare("INSERT INTO identity_principals VALUES (?,?,?,?)").bind(principal, "fixture", "rollback-revocation-" + revoked, null).run();
    await db.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES (?,?,unixepoch()+3600)").bind(tokenHash, principal).run();
    for (const capability of ["state:write", "state:read"]) await db.prepare("INSERT INTO identity_grants VALUES (?,?,?)").bind(principal, ws, capability).run();
    commitFault = async () => {
      if (revoked === "token") await db.prepare("UPDATE identity_tokens SET revoked_at=unixepoch() WHERE token_hash=?").bind(tokenHash).run();
      else await db.prepare("DELETE FROM identity_grants WHERE principal_id=? AND workspace_id=? AND capability=?").bind(principal, ws, revoked).run();
    };
    const path = "/api/v1/state-versions/" + baseline.id + "/actions/rollback";
    assert.equal((await request(path, "POST", undefined, token)).status, 409, revoked);
    assert.equal((await current(ws)).id, baseline.id);
  }
});

test("rollback rechecks state-read immediately before streaming the historical source", async () => {
  const ws = await newWorkspace("rollback-source-read-revoked", "local");
  assert.equal((await lock(ws)).status, 200);
  const bytes = fixture(0, "rollback-source-read", "historical-secret");
  const pending = await attributes(await reserve(ws, bytes, 0, "rollback-source-read"), 201);
  assert.equal((await upload(pending, bytes)).status, 200);
  const baseline = await current(ws);
  assert.equal((await lock(ws, "unlock")).status, 200);
  const principal = "usr-" + randomBytes(32).toString("hex"), token = "cli." + randomBytes(32).toString("base64url");
  await db.prepare("INSERT INTO identity_principals VALUES (?,?,?,?)").bind(principal, "fixture", "rollback-source-read", null).run();
  await db.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES (?,?,unixepoch()+3600)")
    .bind(createHash("sha256").update(token).digest("hex"), principal).run();
  for (const capability of ["state:write", "state:read"]) await db.prepare("INSERT INTO identity_grants VALUES (?,?,?)").bind(principal, ws, capability).run();
  sourceFault = async () => {
    await db.prepare("DELETE FROM identity_grants WHERE principal_id=? AND workspace_id=? AND capability='state:read'").bind(principal, ws).run();
  };
  const response = await request("/api/v1/state-versions/" + baseline.id + "/actions/rollback", "POST", undefined, token);
  assert.equal(response.status, 403);
  assert.equal((await current(ws)).id, baseline.id);
  const versions = await db.prepare("SELECT count(*) AS n FROM state_versions WHERE workspace_id=?").bind(ws).first();
  assert.equal(versions.n, 1);
});

test("rollback receipt cannot issue a download grant after state-read revocation", async () => {
  const ws = await newWorkspace("rollback-receipt-read-revoked", "local");
  assert.equal((await lock(ws)).status, 200);
  const bytes = fixture(0, "rollback-receipt", "historical-secret");
  const pending = await attributes(await reserve(ws, bytes, 0, "rollback-receipt"), 201);
  assert.equal((await upload(pending, bytes)).status, 200);
  const baseline = await current(ws);
  assert.equal((await lock(ws, "unlock")).status, 200);
  const principal = "usr-" + randomBytes(32).toString("hex"), token = "cli." + randomBytes(32).toString("base64url");
  await db.prepare("INSERT INTO identity_principals VALUES (?,?,?,?)").bind(principal, "fixture", "rollback-receipt", null).run();
  await db.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES (?,?,unixepoch()+3600)")
    .bind(createHash("sha256").update(token).digest("hex"), principal).run();
  for (const capability of ["state:write", "state:read"]) await db.prepare("INSERT INTO identity_grants VALUES (?,?,?)").bind(principal, ws, capability).run();
  const path = "/api/v1/state-versions/" + baseline.id + "/actions/rollback";
  commitFault = "after";
  assert.equal((await request(path, "POST", undefined, token)).status, 503);
  const committed = await current(ws);
  assert.notEqual(committed.id, baseline.id);
  await db.prepare("DELETE FROM identity_grants WHERE principal_id=? AND workspace_id=? AND capability='state:read'").bind(principal, ws).run();
  assert.equal((await request(path, "POST", undefined, token)).status, 403);
  const result = await fetch(control + "/internal/state-gateway/workspaces/" + ws + "/result", {
    method: "POST", headers: { authorization: "Bearer " + gatewayToken },
    body: JSON.stringify({ authorization: "Bearer " + token, version: committed.id }),
  });
  assert.equal(result.status, 409);
});

test("hosted lifecycle fixture exercises workspace and state operations", async () => {
  const receipt = join(sandbox, "lifecycle-receipt.json");
  await lifecycle(control, admin, receipt);
  assert.equal(JSON.parse(await readFile(receipt, "utf8")).completed, true);
});

test("deleted workspace restores encrypted state without reviving old grants or crossing workspace scope", async () => {
  const source = await newWorkspace("encrypted-restore-source", "local");
  const other = await newWorkspace("encrypted-restore-other", "local");
  assert.equal((await request("/api/v1/workspaces/" + source, "PATCH", {data: {attributes: {"engine-version": "1.12.4"}}})).status, 200);
  const otherToken = await workspaceToken(other);
  assert.equal((await lock(source)).status, 200);
  const bytes = fixture(0, "restore-lineage", "restore encrypted state");
  const pending = await attributes(await reserve(source, bytes, 0, "restore-lineage"), 201);
  assert.equal((await upload(pending, bytes)).status, 200);
  const published = await current(source);
  const oldURL = published.attributes["hosted-state-download-url"];
  const sourceRow = await db.prepare("SELECT object_key FROM state_versions WHERE id = ?").bind(published.id).first();
  assert.equal((await (await storage.get(sourceRow.object_key)).text()).slice(0, 8), "TPSTATE1");
  assert.equal((await lock(source, "unlock")).status, 200);
  assert.equal((await request(api + "/workspaces/" + source, "DELETE")).status, 204);
  assert.equal((await fetch(oldURL)).status, 404);
  assert.equal((await request(api + "/workspaces/" + source)).status, 404);
  const restored = await attributes(await request("/api/v1/deleted-workspaces/" + source + "/restore", "POST", {
    data: { attributes: { name: "encrypted-restore-target" } },
  }), 201);
  assert.notEqual(restored.id, source);
  assert.equal((await attributes(await request("/api/v1/workspaces/" + restored.id), 200)).attributes["engine-version"], "1.12.4");
  const version = await current(restored.id);
  assert.notEqual(version.id, published.id);
  const response = await fetch(version.attributes["hosted-state-download-url"]);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), bytes);
  assert.equal((await fetch(oldURL)).status, 404);
  assert.equal((await request(api + "/workspaces/" + restored.id + "/current-state-version", "GET", undefined, otherToken)).status, 404);
  assert.equal((await request(api + "/state-versions/" + version.id, "GET", undefined, otherToken)).status, 404);
});

test("manual locks block managed runs without authorizing state writes or unlocking a run", async () => {
  const workspace = await newWorkspace("managed-manual-lock");
  const actions = api + "/workspaces/" + workspace + "/actions/";
  assert.equal((await request(actions + "lock", "POST", { reason: "maintenance" })).status, 200);
  const config = { configuration: 'resource "terraform_data" "test" { input = "fixture" }' };
  assert.equal((await request("/api/v1/workspaces/" + workspace + "/managed-runs", "POST", config)).status, 409);
  assert.equal((await reserve(workspace, fixture(0), 0)).status, 409);
  assert.equal((await request(actions + "unlock", "POST")).status, 200);
  const admitted = await attributes(await request("/api/v1/workspaces/" + workspace + "/managed-runs", "POST", config), 201);
  assert.equal((await request(actions + "force-unlock", "POST")).status, 409);
  assert.equal((await request("/api/v1/runs/" + admitted.id + "/actions/cancel", "POST")).status, 200);
});

test("signed state upload round-trips through independently encrypted R2 staging and commits a durable event", async () => {
  assert.equal((await request("/readyz")).status, 200);
  assert.equal((await fetch(transfer + "/readyz")).status, 204);
  const discovery = await request("/.well-known/terraform.json", "GET", undefined, null);
  assert.equal((await discovery.json())["tfe.v2"], api + "/");
  const workspace = await newWorkspace("round-trip", "local");
  assert.equal((await lock(workspace)).status, 200);
  const bytes = fixture(4, "test-lineage", "x".repeat(150_000));
  const pending = await attributes(await reserve(workspace, bytes, 4), 201);
  assert.equal((await request(api + "/workspaces/" + workspace + "/current-state-version")).status, 404);

  assert.equal((await upload(pending, bytes)).status, 200);
  const published = await current(workspace);
  assert.equal(published.id, pending.id);
  const response = await fetch(published.attributes["hosted-state-download-url"]);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), bytes);
  const row = await db.prepare("SELECT object_key FROM state_versions WHERE id = ?").bind(published.id).first();
  const encrypted = await storage.get(row.object_key);
  assert.equal((await encrypted.text()).slice(0, 8), "TPSTATE1");
  assert.equal((await lock(workspace, "unlock")).status, 200);

  let delivery;
  for (let i = 0; i < 60; i++) {
    delivery = await db.prepare("SELECT delivered_at FROM outbox WHERE id = ?").bind(published.id).first();
    if (delivery?.delivered_at) break;
    await delay(50);
  }
  assert.ok(delivery?.delivered_at);
  const events = await request("/api/v1/workspaces/" + workspace + "/state-events");
  assert.equal((await events.json()).event.id, published.id);
});

test("concurrent locks and concurrent uploads settle under one owner and one fence", async () => {
  const workspace = await newWorkspace("race", "local");
  const tokens = await Promise.all([workspaceToken(workspace), workspaceToken(workspace)]);
  const acquired = await Promise.all(tokens.map(token => lock(workspace, "lock", token)));
  assert.deepEqual(acquired.map(result => result.status).sort(), [200, 409]);
  const owner = tokens[acquired.findIndex(result => result.status === 200)];
  const bytes = fixture(1);
  const pending = await attributes(await reserve(workspace, bytes, 1, "test-lineage", owner), 201);
  const attempts = await Promise.all([upload(pending, bytes), upload(pending, bytes)]);
  assert.deepEqual(attempts.map(result => result.status), [200, 200]);
  assert.equal((await current(workspace)).id, pending.id);
  const count = await db.prepare("SELECT COUNT(*) AS n FROM audit WHERE id = ?").bind(pending.id).first();
  assert.equal(count.n, 1);

  const next = await attributes(await reserve(workspace, fixture(2), 2, "test-lineage", owner), 201);
  assert.equal((await lock(workspace, "force-unlock")).status, 200);
  assert.equal((await lock(workspace, "lock", owner)).status, 200);
  assert.equal((await upload(next, fixture(2))).status, 409);
  assert.equal((await current(workspace)).id, pending.id);
});

test("a retry after the final R2 copy or an acknowledged database commit converges", async () => {
  const workspace = await newWorkspace("crash", "local");
  assert.equal((await lock(workspace)).status, 200);
  for (const [index, fault] of ["before", "after"].entries()) {
    const serial = index + 1;
    const bytes = fixture(serial);
    const pending = await attributes(await reserve(workspace, bytes, serial), 201);
    commitFault = fault;
    assert.equal((await upload(pending, bytes)).status, 503);
    if (fault === "before") {
      assert.equal((await request(api + "/workspaces/" + workspace + "/current-state-version")).status, 404);
    } else {
      assert.equal((await current(workspace)).id, pending.id);
    }
    assert.equal((await upload(pending, bytes)).status, 200);
    assert.equal((await current(workspace)).id, pending.id);
  }
});

test("a staged state commit is fenced when its apply is cancelled", async () => {
  const workspace = await newWorkspace("staged-cancellation");
  const admitted = await attributes(await request("/api/v1/workspaces/" + workspace + "/managed-runs", "POST", {
    configuration: 'resource "terraform_data" "test" { input = "fixture" }',
  }), 201);
  const plan = await (await request("/internal/runner/claim", "POST", undefined, runnerToken)).json();
  const artifact = await fetch(control + "/internal/runner/runs/" + admitted.id + "/plan", {
    method: "PUT", headers: { authorization: "Bearer " + plan.token }, body: "synthetic plan",
  });
  assert.equal(artifact.status, 200);
  const { digest } = await artifact.json();
  assert.equal((await request("/api/v1/runs/" + admitted.id + "/actions/apply", "POST", { "plan-digest": digest })).status, 200);
  const apply = await (await request("/internal/runner/claim", "POST", undefined, runnerToken)).json();
  const bytes = fixture(1);
  const pending = await attributes(await reserve(workspace, bytes, 1, "test-lineage", apply.token), 201);
  commitFault = async () => {
    assert.equal((await request("/api/v1/runs/" + admitted.id + "/actions/cancel", "POST")).status, 200);
  };
  assert.equal((await upload(pending, bytes)).status, 409);
  assert.equal((await request(api + "/workspaces/" + workspace + "/current-state-version")).status, 404);
  assert.equal((await request("/internal/runner/runs/" + admitted.id + "/complete", "POST", { outcome: "success" }, apply.token)).status, 409);
  const row = await db.prepare("SELECT committed_at FROM state_versions WHERE id = ?").bind(pending.id).first();
  assert.equal(row.committed_at, null);
});

test("native and fixed-host runner state commits reject a changed apply lease", async () => {
  for (const mode of ["native", "fixed"]) {
    const workspace = await newWorkspace("lease-fence-" + mode);
    const admitted = await attributes(await request("/api/v1/workspaces/" + workspace + "/managed-runs", "POST", {
      configuration: 'resource "terraform_data" "test" { input = "fixture" }',
    }), 201);
    const plan = await (await request("/internal/runner/claim", "POST", undefined, runnerToken)).json();
    const artifact = await fetch(control + "/internal/runner/runs/" + admitted.id + "/plan", {
      method: "PUT", headers: { authorization: "Bearer " + plan.token }, body: "plan fixture",
    });
    const { digest } = await artifact.json();
    assert.equal((await request("/api/v1/runs/" + admitted.id + "/actions/apply", "POST", { "plan-digest": digest })).status, 200);
    const apply = await (await request("/internal/runner/claim", "POST", undefined, runnerToken)).json();
    const bytes = fixture(1);
    const pending = mode === "native" ? await attributes(await reserve(workspace, bytes, 1, "test-lineage", apply.token), 201) : null;
    commitFault = async () => {
      await db.prepare("UPDATE managed_runs SET lease_hash = ? WHERE id = ?").bind(randomBytes(32).toString("hex"), admitted.id).run();
    };
    const response = mode === "native" ? await upload(pending, bytes) : await fetch(transfer + "/api/v1/runs/" + admitted.id + "/artifacts/state", {
      method: "PUT", headers: { authorization: "Bearer " + apply.token }, body: bytes,
    });
    assert.equal(response.status, 409, await response.text());
    const row = await db.prepare("SELECT latest_version FROM workspaces WHERE id = ?").bind(workspace).first();
    assert.equal(row.latest_version, null);
    assert.equal((await request("/api/v1/runs/" + admitted.id + "/actions/cancel", "POST")).status, 200);
  }
});

test("fixed-host runner state commits once and retries the same lease without another version", async () => {
  const workspace = await newWorkspace("fixed-runner-state");
  const admitted = await attributes(await request("/api/v1/workspaces/" + workspace + "/managed-runs", "POST", {
    configuration: 'resource "terraform_data" "test" { input = "fixture" }',
  }), 201);
  const plan = await (await request("/internal/runner/claim", "POST", undefined, runnerToken)).json();
  const artifact = await fetch(control + "/internal/runner/runs/" + admitted.id + "/plan", {
    method: "PUT", headers: { authorization: "Bearer " + plan.token }, body: "plan fixture",
  });
  const { digest } = await artifact.json();
  assert.equal((await request("/api/v1/runs/" + admitted.id + "/actions/apply", "POST", { "plan-digest": digest })).status, 200);
  const apply = await (await request("/internal/runner/claim", "POST", undefined, runnerToken)).json();
  const path = transfer + "/api/v1/runs/" + admitted.id + "/artifacts/state";
  const send = () => fetch(path, { method: "PUT", headers: { authorization: "Bearer " + apply.token }, body: fixture(1) });
  assert.equal((await send()).status, 204);
  const committed = await current(workspace);
  assert.equal((await send()).status, 200);
  assert.equal((await current(workspace)).id, committed.id);
  const count = await db.prepare("SELECT count(*) AS n FROM state_versions WHERE workspace_id=? AND committed_at IS NOT NULL").bind(workspace).first();
  assert.equal(count.n, 1);
  assert.equal((await request("/api/v1/runs/" + admitted.id + "/actions/cancel", "POST")).status, 200);
});

test("unchanged apply uses a trusted baseline comparison with retry and lease fencing", async () => {
  async function setup(name) {
    const workspace = await newWorkspace(name);
    const initial = fixture(1, "test-lineage", "unchanged payload");
    const response = await fetch(transfer + "/api/v1/workspaces/" + workspace + "/state-versions/actions/upload", {
      method: "POST", headers: { authorization: "Bearer " + admin }, body: initial,
    });
    assert.equal(response.status, 201);
    const baseline = await current(workspace);
    const admitted = await attributes(await request("/api/v1/workspaces/" + workspace + "/managed-runs", "POST", {
      configuration: 'resource "terraform_data" "test" { input = "fixture" }',
    }), 201);
    const plan = await (await request("/internal/runner/claim", "POST", undefined, runnerToken)).json();
    const artifact = await fetch(control + "/internal/runner/runs/" + admitted.id + "/plan", {
      method: "PUT", headers: { authorization: "Bearer " + plan.token }, body: "plan fixture",
    });
    const { digest } = await artifact.json();
    assert.equal((await request("/api/v1/runs/" + admitted.id + "/actions/apply", "POST", { "plan-digest": digest })).status, 200);
    const apply = await (await request("/internal/runner/claim", "POST", undefined, runnerToken)).json();
    const path = transfer + "/api/v1/runs/" + admitted.id + "/artifacts/state";
    const send = bytes => fetch(path, { method: "PUT", headers: { authorization: "Bearer " + apply.token }, body: bytes });
    return { workspace, initial, baseline, admitted, apply, send };
  }
  const good = await setup("unchanged-proof");
  const formatted = JSON.stringify(JSON.parse(good.initial), null, 2);
  proofFault = "after";
  assert.equal((await good.send(formatted)).status, 503);
  assert.equal((await good.send(formatted)).status, 200);
  const done = await request("/internal/runner/runs/" + good.admitted.id + "/complete", "POST",
    { outcome: "unchanged", "state-sha256": createHash("sha256").update(good.initial).digest("hex") }, good.apply.token);
  assert.equal(done.status, 200);
  assert.equal((await done.json()).data.attributes.status, "applied");
  assert.equal((await current(good.workspace)).id, good.baseline.id);

  const changed = await setup("unchanged-changed-data");
  assert.equal((await changed.send(fixture(1, "test-lineage", "different payload"))).status, 409);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM run_unchanged_receipts WHERE run_id=?").bind(changed.admitted.id).first()).n, 0);
  const forged = await request("/internal/runner/runs/" + changed.admitted.id + "/complete", "POST",
    { outcome: "unchanged", "state-sha256": createHash("sha256").update(changed.initial).digest("hex") }, changed.apply.token);
  assert.equal((await forged.json()).data.attributes.status, "state_diverged");

  const stale = await setup("unchanged-stale-lease");
  proofFault = async () => { await db.prepare("UPDATE managed_runs SET lease_hash=? WHERE id=?").bind(randomBytes(32).toString("hex"), stale.admitted.id).run(); };
  assert.equal((await stale.send(stale.initial)).status, 401);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM run_unchanged_receipts WHERE run_id=?").bind(stale.admitted.id).first()).n, 0);
  assert.equal((await request("/api/v1/runs/" + stale.admitted.id + "/actions/cancel", "POST")).status, 200);
  const fenced = await setup("unchanged-stale-fence");
  proofFault = async () => { await db.prepare("UPDATE workspaces SET fence=fence+1 WHERE id=?").bind(fenced.workspace).run(); };
  assert.equal((await fenced.send(fenced.initial)).status, 409);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM run_unchanged_receipts WHERE run_id=?").bind(fenced.admitted.id).first()).n, 0);
  assert.equal((await request("/api/v1/runs/" + fenced.admitted.id + "/actions/cancel", "POST")).status, 200);
});

test("a run cannot be claimed until its configuration upload commits", async () => {
  const workspace = await newWorkspace("pending-configuration");
  const admitted = await attributes(await request("/api/v1/workspaces/" + workspace + "/managed-runs", "POST", {
    configuration: 'resource "terraform_data" "test" { input = "fixture" }',
  }), 201);
  const cv = "cv-" + crypto.randomUUID();
  await db.prepare("INSERT INTO configuration_versions (id, workspace_id, actor, source, status, auto_queue_runs, speculative, grant_expires, created_at) VALUES (?, ?, 'test', 'tfe-api', 'pending', 1, 0, ?, ?)")
    .bind(cv, workspace, Math.floor(Date.now() / 1000) + 3600, Math.floor(Date.now() / 1000)).run();
  await db.prepare("UPDATE managed_runs SET configuration_version_id = ? WHERE id = ?").bind(cv, admitted.id).run();
  const claim = () => request("/internal/runner/claim", "POST", undefined, runnerToken);
  assert.equal((await claim()).status, 204);
  await db.prepare("UPDATE configuration_versions SET status = 'uploaded' WHERE id = ?").bind(cv).run();
  assert.equal((await claim()).status, 200);
  assert.equal((await request("/api/v1/runs/" + admitted.id + "/actions/cancel", "POST")).status, 200);
});

test("configuration upload requires a scoped capability and reads enforce workspace scope", async () => {
  const workspace = await newWorkspace("config-capability");
  const other = await newWorkspace("config-other");
  const token = await workspaceToken(workspace);
  const otherToken = await workspaceToken(other);
  const response = await request(api + "/workspaces/" + workspace + "/configuration-versions", "POST", {
    data: { type: "configuration-versions", attributes: { speculative: true } },
  }, token);
  const item = await attributes(response, 201);
  const signed = new URL(item.attributes["upload-url"]);
  assert.equal((await request(api + "/configuration-versions/" + item.id, "GET", undefined, otherToken)).status, 404);
  const unsigned = new URL(signed); unsigned.search = "";
  assert.equal((await fetch(unsigned, { method: "PUT", body: "archive" })).status, 403);
  assert.equal((await fetch(signed, { method: "PUT", body: "archive" })).status, 200);
  const uploaded = await attributes(await request(api + "/configuration-versions/" + item.id, "GET", undefined, token), 200);
  assert.equal(uploaded.attributes.status, "uploaded");
  assert.equal(new URL(uploaded.attributes["upload-url"]).search, "");
});

test("configuration gateway encrypts before staging and runner decrypts the committed archive", async () => {
  const workspace = await newWorkspace("encrypted-configuration");
  const config = await attributes(await request(api + "/workspaces/" + workspace + "/configuration-versions", "POST", {
    data: { type: "configuration-versions", attributes: { "auto-queue-runs": false } },
  }), 201);
  const original = new URL(config.attributes["upload-url"]);
  const upload = new URL(original.pathname + original.search, transfer);
  const payload = Buffer.from("fixture configuration payload".repeat(5000));
  commitFault = async () => {
    const row = await db.prepare("SELECT staging_key FROM configuration_transfers WHERE configuration_id=?").bind(config.id).first();
    const staging = await pool.getR2Bucket("STAGING");
    const object = await staging.get(row.staging_key);
    const bytes = Buffer.from(await object.arrayBuffer());
    assert.equal(bytes.subarray(0, 8).toString(), "TPSTATE1");
    assert.equal(bytes.includes(payload.subarray(0, 64)), false);
  };
  assert.equal((await fetch(upload, { method: "PUT", body: payload })).status, 200);
  const cv = await db.prepare("SELECT status,object_key,encryption_transfer_id FROM configuration_versions WHERE id=?").bind(config.id).first();
  assert.equal(cv.status, "uploaded"); assert.ok(cv.encryption_transfer_id);
  const artifactStorage = await pool.getR2Bucket("ARTIFACTS");
  const stored = Buffer.from(await (await artifactStorage.get(cv.object_key)).arrayBuffer());
  assert.equal(stored.subarray(0, 8).toString(), "TPSTATE1");
  assert.equal(stored.includes(payload.subarray(0, 64)), false);
  const run = await attributes(await request(api + "/runs", "POST", { data: { type: "runs", attributes: {}, relationships: {
    workspace: { data: { type: "workspaces", id: workspace } },
    "configuration-version": { data: { type: "configuration-versions", id: config.id } },
  } } }), 201);
  const claimResponse = await request("/internal/runner/claim", "POST", undefined, runnerToken);
  assert.equal(claimResponse.status, 200);
  const lease = await claimResponse.json();
  assert.equal(lease.id, run.id);
  const downloaded = await fetch(control + "/internal/runner/runs/" + run.id + "/config", { headers: { authorization: "Bearer " + lease.token } });
  assert.equal(downloaded.status, 200);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), payload);
});

test("managed default, unauthorized access, modified grants, and mismatched state all fail closed", async () => {
  const managed = await newWorkspace("managed");
  assert.equal((await lock(managed)).status, 200);
  assert.equal((await reserve(managed, fixture(0), 0)).status, 409);
  assert.equal((await lock(managed, "unlock")).status, 200);
  assert.equal((await reserve(managed, fixture(1), 1)).status, 409);
  const target = await newWorkspace("protected", "local");
  const unrelated = await workspaceToken(managed);
  assert.equal((await lock(target, "lock", unrelated)).status, 404);
  assert.equal((await lock(target)).status, 200);
  const pending = await attributes(await reserve(target, fixture(1), 1), 201);
  const url = new URL(pending.attributes["hosted-state-upload-url"]);
  url.searchParams.set("token", url.searchParams.get("token").slice(0, -1) + "!");
  assert.equal((await fetch(url, { method: "PUT", body: fixture(1) })).status, 403);
  assert.equal((await upload(pending, fixture(2))).status, 422);
  assert.equal((await request(api + "/workspaces/" + target + "/current-state-version")).status, 404);
});

async function exerciseStockClient(binary, name, qualifyOutput = false) {
  const id = await newWorkspace(name, "local");
  const token = await workspaceToken(id);
  const dir = join(sandbox, name);
  await import("node:fs/promises").then(fs => fs.mkdir(dir));
  const config = join(dir, "cli.tfrc");
  await writeFile(config, [
    'host "terrapod.example" {',
    '  services = { "tfe.v2" = "http://127.0.0.1:' + proxy.address().port + api + '/" }',
    "}",
    'credentials "terrapod.example" { token = "' + token + '" }',
  ].join("\n"));
  await writeFile(join(dir, "main.tf"), [
    "terraform {",
    "  cloud {",
    '    hostname = "terrapod.example"',
    '    organization = "default"',
    '    workspaces { name = "' + name + '" }',
    "  }",
    "}",
    'resource "terraform_data" "example" { input = "from-stock-tofu" }',
    'output "probe" { value = "contract" }',
    'output "secret" {', '  value = "hidden"', '  sensitive = true', '}',
  ].join("\n"));
  const opts = {
    cwd: dir, env: { ...process.env, TF_CLI_CONFIG_FILE: config, TF_IN_AUTOMATION: "1", CHECKPOINT_DISABLE: "1" },
    timeout: 30_000,
  };
  await run(binary, ["init", "-no-color", "-input=false"], opts);
  await run(binary, ["apply", "-no-color", "-auto-approve", "-input=false"], opts);
  const state = await run(binary, ["state", "pull"], opts);
  const document = JSON.parse(state.stdout);
  assert.equal(document.resources[0].instances[0].attributes.input.value, "from-stock-tofu");
  assert.match((await run(binary, ["state", "list"], opts)).stdout, /terraform_data\.example/);
  document.serial++;
  document.outputs.cli_contract = { value: "pushed", type: "string" };
  const pushed = join(dir, "pushed.tfstate");
  await writeFile(pushed, JSON.stringify(document));
  await run(binary, ["state", "push", pushed], opts);
  assert.equal(JSON.parse((await run(binary, ["state", "pull"], opts)).stdout).outputs.cli_contract.value, "pushed");
  if (qualifyOutput) {
    outputRequests = [];
    const output = JSON.parse((await run(binary, ["output", "-json"], opts)).stdout);
    assert.ok(outputRequests.some(path => path.includes("current-state-version-outputs")));
    assert.ok(outputRequests.some(path => path.includes("state-version-outputs/wsout-")));
    assert.ok(!outputRequests.some(path => /state-versions\/.*(?:download|content)/.test(path)));
    outputRequests = undefined;
    assert.equal(output.probe.value, "contract");
    assert.equal(output.secret.value, "hidden");
  }
}

test("stock OpenTofu local execution publishes real state through the gateway", {
  skip: !process.env.TP_TOFU_BIN, timeout: 90_000,
}, async () => {
  await exerciseStockClient(process.env.TP_TOFU_BIN, "stock-tofu", true);
});

async function exerciseStockRemote(binary, engine) {
  const name = "stock-remote-" + engine;
  const workspace = await newWorkspace(name);
  const directory = join(sandbox, name);
  await import("node:fs/promises").then(fs => fs.mkdir(directory));
  const config = join(directory, "cli.tfrc");
  await writeFile(config, [
    'host "terrapod.example" {',
    '  services = { "tfe.v2" = "http://127.0.0.1:' + proxy.address().port + api + '/" }',
    "}",
    'credentials "terrapod.example" { token = "' + admin + '" }',
  ].join("\n"), { mode: 0o600 });
  await writeFile(join(directory, "main.tf"), [
    "terraform {", "  cloud {", '    hostname = "terrapod.example"',
    '    organization = "default"', '    workspaces { name = "' + name + '" }', "  }", "}",
    'resource "terraform_data" "example" { input = "remote-stock-tofu" }',
  ].join("\n"));
  const opts = { cwd: directory, env: { ...process.env, TF_CLI_CONFIG_FILE: config, TF_IN_AUTOMATION: "1", CHECKPOINT_DISABLE: "1" }, timeout: 90_000 };
  await run(binary, ["init", "-no-color", "-input=false"], opts);
  let stopped = false;
  let workerError;
  const pump = (async () => {
    while (!stopped) {
      const ready = await db.prepare("SELECT id FROM managed_runs WHERE workspace_id = ? AND status IN ('queued', 'apply_queued') LIMIT 1")
        .bind(workspace).first();
      if (ready) {
        try {
          await run(process.execPath, [new URL("../runner/once.mjs", import.meta.url).pathname.replaceAll("%20", " ")], {
            env: { ...process.env, TP_CONTROL_URL: control, TP_RUNNER_TOKEN: runnerToken, TP_ALLOW_LOCAL_HTTP: "true", TP_TOFU_BIN: binary }, timeout: 60_000,
          });
        } catch (error) { workerError = error; stopped = true; }
      } else await delay(100);
    }
  })();
  try {
    await run(binary, ["plan", "-no-color", "-input=false"], opts);
    await run(binary, ["apply", "-no-color", "-auto-approve", "-input=false"], opts);
    if (workerError) throw workerError;
    const latest = await current(workspace);
    const response = await fetch(latest.attributes["hosted-state-download-url"]);
    assert.equal((await response.json()).resources[0].instances[0].attributes.input.value, "remote-stock-tofu");
    const source = await readFile(join(directory, "main.tf"), "utf8");
    await writeFile(join(directory, "main.tf"), source.replace("remote-stock-tofu", "remote-stock-tofu-approved"));
    const interactive = await new Promise((resolve, reject) => {
      const child = spawn(binary, ["apply", "-no-color", "-input=true"], {
        cwd: directory, env: opts.env, stdio: ["pipe", "pipe", "pipe"], timeout: 90_000,
      });
      let stdout = ""; let stderr = "";
      child.stdout.on("data", chunk => { stdout += chunk; });
      child.stderr.on("data", chunk => { stderr += chunk; });
      child.once("error", reject);
      child.once("close", code => code === 0 ? resolve(stdout) : reject(new Error("Interactive apply failed: " + stderr)));
      child.stdin.end("yes\n");
    });
    assert.match(interactive, /Only 'yes' will be accepted/);
    const approved = await current(workspace);
    const approvedState = await fetch(approved.attributes["hosted-state-download-url"]);
    assert.equal((await approvedState.json()).resources[0].instances[0].attributes.input.value, "remote-stock-tofu-approved");
    const afterApproval = await readFile(join(directory, "main.tf"), "utf8");
    await writeFile(join(directory, "main.tf"), afterApproval.replace("remote-stock-tofu-approved", "remote-stock-tofu-saved"));
    await run(binary, ["plan", "-no-color", "-input=false", "-out=saved.tfplan"], opts);
    await run(binary, ["apply", "-no-color", "-input=false", "saved.tfplan"], opts);
    const saved = await current(workspace);
    const savedState = await fetch(saved.attributes["hosted-state-download-url"]);
    assert.equal((await savedState.json()).resources[0].instances[0].attributes.input.value, "remote-stock-tofu-saved");
  } finally {
    stopped = true;
    await pump;
  }
}

for (const [engine, binary] of [["OpenTofu", process.env.TP_TOFU_BIN], ["Terraform", process.env.TP_TERRAFORM_BIN]]) {
  test(`stock ${engine} remote plan and apply run through the controller`, {
    skip: !binary, timeout: 120_000,
  }, async () => exerciseStockRemote(binary, engine.toLowerCase()));
}

test("stock Terraform local execution publishes real state through the gateway", {
  skip: !process.env.TP_TERRAFORM_BIN, timeout: 90_000,
}, async () => {
  await exerciseStockClient(process.env.TP_TERRAFORM_BIN, "stock-terraform");
});

// Opt in to stock client state-version output qualification.
for (const [engine, binary] of [["OpenTofu", process.env.TP_TOFU_BIN], ["Terraform", process.env.TP_TERRAFORM_BIN]]) {
  test(`stock ${engine} state-version output qualification`, {
    skip: !binary || process.env.TP_QUALIFY_OUTPUT !== "1", timeout: 90_000,
  }, async () => exerciseStockClient(binary, "qualify-output-" + engine.toLowerCase(), true));
}

async function stockExtraFixture(binary, name, useAdmin = false) {
  const id = await newWorkspace(name, "local");
  const token = useAdmin ? admin : await workspaceToken(id);
  const dir = join(sandbox, name);
  await import("node:fs/promises").then(fs => fs.mkdir(dir));
  const config = join(dir, "cli.tfrc");
  await writeFile(config, [
    'host "terrapod.example" {',
    '  services = { "tfe.v2" = "http://127.0.0.1:' + proxy.address().port + api + '/" }',
    "}",
    'credentials "terrapod.example" { token = "' + token + '" }',
  ].join("\n"), { mode: 0o600 });
  await writeFile(join(dir, "main.tf"), [
    "terraform {", "  cloud {", '    hostname = "terrapod.example"',
    '    organization = "default"', '    workspaces { name = "' + name + '" }', "  }", "}",
    'resource "terraform_data" "probe" { input = "contract" }',
  ].join("\n"));
  const opts = { cwd: dir, env: { PATH: process.env.PATH, HOME: dir, TF_CLI_CONFIG_FILE: config, TF_IN_AUTOMATION: "1", CHECKPOINT_DISABLE: "1" }, timeout: 30_000 };
  await run(binary, ["init", "-no-color", "-input=false"], opts);
  return { id, opts };
}

for (const [engine, binary] of [["OpenTofu", process.env.TP_TOFU_BIN], ["Terraform", process.env.TP_TERRAFORM_BIN]]) {
  test(`stock ${engine} imports a built-in resource`, { skip: !binary, timeout: 90_000 }, async () => {
    const { opts } = await stockExtraFixture(binary, "stock-import-" + engine.toLowerCase());
    await run(binary, ["import", "-no-color", "-input=false", "terraform_data.probe", "imported-id"], opts);
    assert.match((await run(binary, ["state", "list"], opts)).stdout, /terraform_data\.probe/);
  });
  test(`stock ${engine} respects workspace locks and force-unlock`, { skip: !binary, timeout: 90_000 }, async () => {
    const name = "stock-lock-" + engine.toLowerCase();
    const { id, opts } = await stockExtraFixture(binary, name, true);
    const lockId = "default/" + name;
    assert.equal((await lock(id)).status, 200);
    assert.equal((await attributes(await request(api + "/workspaces/" + id), 200)).attributes.locked, true);
    await assert.rejects(run(binary, ["plan", "-no-color", "-input=false"], opts), error => {
      assert.match(error.stderr, /lock/i);
      assert.ok(error.stderr.includes(lockId), "CLI did not report the fixture lock ID");
      return true;
    });
    await assert.rejects(run(binary, ["force-unlock", "-force", id], opts), error => {
      assert.match(error.stderr, /does not match existing lock ID/); return true;
    });
    assert.equal((await attributes(await request(api + "/workspaces/" + id), 200)).attributes.locked, true);
    await run(binary, ["force-unlock", "-force", lockId], opts);
    assert.equal((await attributes(await request(api + "/workspaces/" + id), 200)).attributes.locked, false);
    await run(binary, ["plan", "-no-color", "-input=false"], opts);
  });
}

test("fixed-host manual gateway streams exactly 256 MiB through encrypted staging", {
  skip: process.env.TP_LARGE_STATE !== "1", timeout: 180_000,
}, async () => {
  const limit = 256 * 1024 * 1024;
  const scalar = process.env.TP_LARGE_SCALAR === "1";
  const start = Buffer.from(scalar ? '{"version":4,"serial":1,"lineage":"test-lineage","padding":"' : '{"version":4,"serial":1,"lineage":"test-lineage","padding":[');
  const end = Buffer.from(scalar ? '"}' : "]}");
  const block = Buffer.from(scalar ? "x".repeat(65536) : '"' + "x".repeat(65530) + '",');
  function* chunks() {
    yield start;
    let remaining = limit - start.length - end.length;
    while (remaining > block.length + (scalar ? 0 : 2)) { yield block; remaining -= block.length; }
    yield Buffer.from(scalar ? "y".repeat(remaining) : '"' + "y".repeat(remaining - 2) + '"');
    yield end;
  }
  const hash = createHash("sha256");
  for (const chunk of chunks()) hash.update(chunk);
  const expected = hash.digest("hex");
  const workspace = await newWorkspace("fixed-manual-limit");
  let peakGatewayRSS = 0;
  const rssProbe = process.env.TP_RSS_PROBE === "1" ? setInterval(() => {
    run("ps", ["-o", "rss=", "-p", String(gatewayProcess.pid)]).then(({ stdout }) => {
      peakGatewayRSS = Math.max(peakGatewayRSS, Number(stdout.trim()) || 0);
    }).catch(() => {});
  }, 100) : null;
  const session = connect(transfer);
  try {
    const stream = session.request({
      ":method": "POST", ":path": "/api/v1/workspaces/" + workspace + "/state-versions/actions/upload",
      authorization: "Bearer " + admin, "content-length": String(limit), "content-type": "application/json",
    });
    const errors = [];
    stream.on("data", data => errors.push(data));
    const response = once(stream, "response"), ended = once(stream, "end");
    Readable.from(chunks()).pipe(stream);
    const [[headers]] = await Promise.all([response, ended]);
    assert.equal(headers[":status"], 201, Buffer.concat(errors).toString());
  } finally { session.destroy(); if (rssProbe) clearInterval(rssProbe); }
  if (rssProbe) { assert.ok(peakGatewayRSS > 0); console.log("gateway peak sampled RSS KiB", peakGatewayRSS); }
  const state = await current(workspace);
  const result = await fetch(state.attributes["hosted-state-download-url"]);
  const checksum = createHash("sha256"); let size = 0;
  for await (const bytes of result.body) { size += bytes.length; checksum.update(bytes); }
  assert.equal(size, limit);
  assert.equal(checksum.digest("hex"), expected);
});

test("the HTTP/2 transfer gateway streams and round-trips exactly 256 MiB of state", {
  skip: process.env.TP_LARGE_STATE !== "1", timeout: 180_000,
}, async () => {
  const limit = 256 * 1024 * 1024;
  const start = Buffer.from('{"version":4,"serial":1,"lineage":"test-lineage","padding":[');
  const end = Buffer.from("]}");
  const block = Buffer.from('"' + "x".repeat(65530) + '",');
  function* chunks() {
    yield start;
    let remaining = limit - start.length - end.length;
    while (remaining > block.length + 2) {
      yield block;
      remaining -= block.length;
    }
    yield Buffer.from('"' + "y".repeat(remaining - 2) + '"');
    yield end;
  }
  const hashes = [createHash("md5"), createHash("sha256")];
  for (const chunk of chunks()) for (const hash of hashes) hash.update(chunk);
  const workspace = await newWorkspace("state-limit", "local");
  assert.equal((await lock(workspace)).status, 200);
  const pending = await attributes(await request(api + "/workspaces/" + workspace + "/state-versions", "POST", {
    data: { attributes: { serial: 1, lineage: "test-lineage", md5: hashes[0].digest("hex") } },
  }), 201);
  const uploadURL = new URL(pending.attributes["hosted-state-upload-url"]);
  const session = connect(uploadURL.origin);
  try {
    const stream = session.request({
      ":method": "PUT", ":path": uploadURL.pathname + uploadURL.search,
      "content-length": String(limit), "content-type": "application/octet-stream",
    });
    const errors = [];
    stream.on("data", data => errors.push(data));
    const response = once(stream, "response");
    const ended = once(stream, "end");
    Readable.from(chunks()).pipe(stream);
    const [[headers]] = await Promise.all([response, ended]);
    assert.equal(headers[":status"], 200, Buffer.concat(errors).toString());
  } finally {
    session.destroy();
  }
  const state = await current(workspace);
  const result = await fetch(state.attributes["hosted-state-download-url"]);
  const checksum = createHash("sha256");
  let size = 0;
  for await (const bytes of result.body) {
    size += bytes.length;
    checksum.update(bytes);
  }
  assert.equal(size, limit);
  assert.equal(checksum.digest("hex"), hashes[1].digest("hex"));
});

test("managed execution applies the reviewed native OpenTofu plan and commits the resulting state", {
  skip: !process.env.TP_TOFU_BIN, timeout: 60_000,
}, async () => {
  const workspace = await newWorkspace("controller-run");
  const runPath = "/api/v1/runs/";
  const admit = async () => attributes(await request("/api/v1/workspaces/" + workspace + "/managed-runs", "POST", {
    configuration: 'resource "terraform_data" "managed" { input = "approved-by-controller" }',
  }), 201);
  const admitted = await admit();
  const launch = () => run(process.execPath, [new URL("../runner/once.mjs", import.meta.url).pathname.replaceAll("%20", " ")], {
    env: { ...process.env, TP_CONTROL_URL: control, TP_RUNNER_TOKEN: runnerToken, TP_ALLOW_LOCAL_HTTP: "true" },
  });
  await launch();
  const planned = await attributes(await request(runPath + admitted.id), 200);
  assert.equal(planned.attributes.status, "planned");
  const applyPath = runPath + admitted.id + "/actions/apply";
  assert.equal((await request(applyPath, "POST", { "plan-digest": "0".repeat(64) })).status, 409);
  await db.prepare("UPDATE workspaces SET state_diverged = 1 WHERE id = ?").bind(workspace).run();
  assert.equal((await request(applyPath, "POST", { "plan-digest": planned.attributes["plan-digest"] })).status, 409);
  await db.prepare("UPDATE workspaces SET state_diverged = 0 WHERE id = ?").bind(workspace).run();
  assert.equal((await request(applyPath, "POST", { "plan-digest": planned.attributes["plan-digest"] })).status, 200);
  commitFault = "after";
  await launch();
  const applied = await attributes(await request(runPath + admitted.id), 200);
  assert.equal(applied.attributes.status, "applied");
  const state = await current(workspace);
  const download = await fetch(state.attributes["hosted-state-download-url"]);
  const restored = await download.json();
  assert.equal(restored.resources[0].instances[0].attributes.input.value, "approved-by-controller");
  restored.serial += 1;
  const compact = JSON.stringify(restored);
  await db.prepare("UPDATE workspaces SET state_diverged = 1 WHERE id = ?").bind(workspace).run();
  const recovery = await attributes(await request(api + "/workspaces/" + workspace + "/actions/recover-state", "POST", {
    "expected-state-version": state.id, reason: "Reviewed synthetic recovery",
    serial: restored.serial, lineage: restored.lineage, md5: createHash("md5").update(compact).digest("hex"),
  }), 201);
  assert.equal((await upload(recovery, compact)).status, 200);

  const unchanged = await admit();
  await launch();
  const noChanges = await attributes(await request(runPath + unchanged.id), 200);
  assert.equal((await request(runPath + unchanged.id + "/actions/apply", "POST", {
    "plan-digest": noChanges.attributes["plan-digest"],
  })).status, 200);
  await launch();
  assert.equal((await attributes(await request(runPath + unchanged.id), 200)).attributes.status, "applied");
  assert.equal((await current(workspace)).id, recovery.id);
});

test("a real SOPS document is resolved only by its bound active apply lease", {
  skip: !process.env.TP_SOPS_BIN, timeout: 40_000,
}, async () => {
  const ws = await newWorkspace("sops");
  const recipient = (await (await request("/api/v1/secrets/recipient")).json()).recipient;
  assert.match(recipient, /^age1/);
  const path = join(sandbox, "fixture.json");
  const values = { private_value: "fixture-" + randomBytes(8).toString("hex") };
  assert.equal((await request("/api/v1/workspaces/" + ws + "/secret-versions", "POST", {
    name: "plaintext", document: JSON.stringify({ ...values, sops: {} }),
  })).status, 422);
  await writeFile(path, JSON.stringify(values), { mode: 0o600 });
  const { stdout: document } = await run(process.env.TP_SOPS_BIN, ["--encrypt", "--age", recipient, path]);
  assert.equal(document.includes(values.private_value), false);
  const uploadResult = await request("/api/v1/workspaces/" + ws + "/secret-versions", "POST", { name: "fixture", document });
  const version = await attributes(uploadResult, 201);
  const launched = await attributes(await request("/api/v1/workspaces/" + ws + "/managed-runs", "POST", {
    configuration: 'resource "terraform_data" "sops" { input = "test" }', "apply-secret": version.id,
  }), 201);
  const lease = await (await request("/internal/runner/claim", "POST", undefined, runnerToken)).json();
  const internal = "/internal/runner/runs/" + launched.id + "/";
  assert.equal((await request(internal + "secrets", "GET", undefined, lease.token)).status, 403);
  const plan = await fetch(control + internal + "plan", {
    method: "PUT", headers: { authorization: "Bearer " + lease.token }, body: "plan authorization fixture",
  });
  assert.equal(plan.status, 200);
  const { digest } = await plan.json();
  const action = "/api/v1/runs/" + launched.id + "/actions/";
  assert.equal((await request(action + "apply", "POST", { "plan-digest": digest })).status, 200);
  const apply = await (await request("/internal/runner/claim", "POST", undefined, runnerToken)).json();
  const secret = await request(internal + "secrets", "GET", undefined, apply.token);
  assert.equal(secret.status, 200);
  assert.deepEqual(await secret.json(), values);
  assert.equal((await request(action + "cancel", "POST")).status, 200);
  assert.equal((await request(internal + "secrets", "GET", undefined, apply.token)).status, 403);
  const audit = await db.prepare("SELECT * FROM secret_access WHERE run_id = ?").bind(launched.id).first();
  assert.equal(audit.secret_version, version.id);
  assert.equal(JSON.stringify(audit).includes(values.private_value), false);
});

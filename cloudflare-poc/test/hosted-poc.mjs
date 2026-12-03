import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { verifyStagedState } from "./qualification-staging.mjs";
import { validateUploadFixtureRoot } from "./upload-fixture-root.mjs";

const credentialsFormat = process.argv[2];
const tofu = process.env.TP_TOFU_BIN;
const sops = process.env.TP_SOPS_BIN;
const selected = process.env.TP_HOSTED_CHECK ?? "all";
assert.ok(credentialsFormat && tofu, "Supply the PoC secrets file and TP_TOFU_BIN");
if (["all", "managed"].includes(selected)) assert.ok(sops, "The managed SOPS check requires TP_SOPS_BIN");
const credentials = JSON.parse(await readFile(credentialsFormat, "utf8"));
const { ADMIN_TOKEN, PUBLIC_URL, RUNNER_TOKEN, TRANSFER_TOKEN, TRANSFER_URL } = credentials;
const control = new URL(PUBLIC_URL);
const transfer = new URL(TRANSFER_URL);
const spectrum = transfer.protocol === "https:";
assert.equal(control.protocol, "https:");
assert.ok(spectrum || (transfer.protocol === "http:" && transfer.hostname === "127.0.0.1"));
assert.ok(TRANSFER_TOKEN && ADMIN_TOKEN && RUNNER_TOKEN);
const root = new URL("../", import.meta.url);
const run = promisify(execFile);
const id = randomBytes(5).toString("hex");
const api = "/api/tfe/v2";
const uploadRoot = process.env.TP_UPLOAD_FIXTURE_ROOT;
if (selected === "stock-boundary" && process.env.TP_QUAL_PREFIX) assert.ok(uploadRoot, "An isolated upload fixture root is required");
const temporaryRoot = uploadRoot ? await validateUploadFixtureRoot(uploadRoot,process.env.TP_QUAL_PREFIX) : tmpdir();
const directory = await mkdtemp(join(temporaryRoot, "terrapod-hosted-fixture-"));
const quiet = { TF_IN_AUTOMATION: "1", CHECKPOINT_DISABLE: "1", PATH: process.env.PATH };
let gateway;

async function request(path, method = "GET", value, bearer = ADMIN_TOKEN) {
  const headers = new Headers();
  if (bearer) headers.set("Authorization", "Bearer " + bearer);
  if (value !== undefined) headers.set("content-type", "application/json");
  return fetch(new URL(path, control), {
    method, headers, body: value === undefined ? undefined : JSON.stringify(value), redirect: "error",
  });
}

async function status(response, expected, label) {
  if (response.status !== expected) {
    await response.body?.cancel();
    throw new Error(label + " returned HTTP " + response.status + ", expected " + expected);
  }
  return response;
}

async function data(response, expected, label) {
  return (await (await status(response, expected, label)).json()).data;
}

async function ready(url, expected) {
  for (let i = 0; i < 60; i++) {
    const response = await fetch(url).catch(() => null);
    if (response?.status === expected) {
      await response.body?.cancel();
      return;
    }
    await response?.body?.cancel();
    await delay(1000);
  }
  throw new Error("Readiness probe timed out at " + new URL(url).hostname);
}

async function workspace(name, mode) {
  return data(await request(api + "/organizations/default/workspaces", "POST", {
    data: { attributes: { name: "poc-" + id + "-" + name, "execution-mode": mode } },
  }), 201, "Create workspace");
}

async function current(workspace) {
  return data(await request(api + "/workspaces/" + workspace + "/current-state-version"), 200, "Read current state");
}

async function stockWorkspace() {
  const ws = await workspace("stock", "local");
  const { token } = await data(await request("/api/v1/workspaces/" + ws.id + "/tokens", "POST"), 201, "Mint workspace token");
  const workdir = join(directory, "stock");
  await mkdir(workdir);
  const config = join(workdir, "fixture.tfrc");
  await writeFile(config, 'credentials "' + control.hostname + '" { token = "' + token + '" }\n', { mode: 0o600 });
  await writeFile(join(workdir, "main.tf"), [
    "terraform {",
    "  cloud {",
    '    hostname = "' + control.hostname + '"',
    '    organization = "default"',
    '    workspaces { name = "' + ws.attributes.name + '" }',
    "  }",
    "}",
    'resource "terraform_data" "hosted" { input = "hosted-poc" }',
  ].join("\n"));
  const args = { cwd: workdir, env: { ...quiet, HOME: workdir, TF_CLI_CONFIG_FILE: config }, timeout: 120_000 };
  await run(tofu, ["init", "-no-color", "-input=false"], args);
  return { ws, args };
}

async function stockClient() {
  const { ws, args } = await stockWorkspace();
  await run(tofu, ["apply", "-no-color", "-input=false", "-auto-approve"], args);
  const { stdout } = await run(tofu, ["state", "pull"], args);
  assert.equal(JSON.parse(stdout).resources[0].instances[0].attributes.input.value, "hosted-poc");
  const version = await current(ws.id);
  for (let attempt = 0; attempt < 30; attempt++) {
    const events = await status(await request("/api/v1/workspaces/" + ws.id + "/state-events"), 200, "Read queue projection");
    if ((await events.json()).event?.id === version.id) {
      console.log("PASS stock OpenTofu init, apply, state pull, and Queues-to-Durable-Object settlement");
      return;
    }
    await delay(1000);
  }
  throw new Error("State commit did not reach the queue projection");
}

async function waitForRun(path, expected, queued) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const item = await data(await request(path), 200, "Read managed run");
    const currentStatus = item.attributes.status;
    if (currentStatus === expected) return item;
    assert.ok(queued.includes(currentStatus), "Unexpected managed run status " + currentStatus);
    await delay(1000);
  }
  throw new Error("Managed run did not reach " + expected);
}

async function managed() {
  const ws = await workspace("managed", "remote");
  const result = await status(await request("/api/v1/secrets/recipient"), 200, "Get SOPS age recipient");
  const { recipient } = await result.json();
  const fixture = join(directory, "secret-fixture.json");
  await writeFile(fixture, JSON.stringify({ fixture_value: randomBytes(16).toString("hex") }), { mode: 0o600 });
  const { stdout: document } = await run(sops, ["--encrypt", "--age", recipient, fixture], {
    env: { ...quiet, HOME: directory },
  });
  const secret = await data(await request("/api/v1/workspaces/" + ws.id + "/secret-versions", "POST", {
    name: "synthetic", document,
  }), 201, "Store SOPS ciphertext");
  const created = await data(await request("/api/v1/workspaces/" + ws.id + "/managed-runs", "POST", {
    configuration: 'resource "terraform_data" "managed" { input = "reviewed-plan" }',
    "apply-secret": secret.id,
  }), 201, "Queue managed run");
  const onceRunner = () => run(process.execPath, [fileURLToPath(new URL("runner/once.mjs", root))], {
    env: { ...quiet, TP_TOFU_BIN: tofu, TP_CONTROL_URL: control.origin, TP_RUNNER_TOKEN: RUNNER_TOKEN,
      TP_ALLOW_LOCAL_HTTP: "true" },
    timeout: 180_000,
  });
  const path = "/api/v1/runs/" + created.id;
  if (!spectrum) await onceRunner();
  const planned = await waitForRun(path, "planned", ["queued", "planning"]);
  assert.equal(planned.attributes.status, "planned");
  await status(await request(path + "/actions/apply", "POST", { "plan-digest": "0".repeat(64) }), 409, "Reject changed plan");
  await status(await request(path + "/actions/apply", "POST", { "plan-digest": planned.attributes["plan-digest"] }), 200, "Approve exact plan");
  if (!spectrum) await onceRunner();
  await waitForRun(path, "applied", ["apply_queued", "applying"]);
  const state = await current(ws.id);
  const download = await status(await fetch(state.attributes["hosted-state-download-url"]), 200, "Download managed state");
  assert.equal((await download.json()).resources[0].instances[0].attributes.input.value, "reviewed-plan");
  assert.equal((await data(await request(path), 200, "Read applied run")).attributes.status, "applied");
  console.log("PASS managed OpenTofu plan approval and apply with hosted SOPS Container" +
    (spectrum ? " and Cloudflare Container runners" : ""));
}

async function fencing() {
  const ws = await workspace("fence", "local");
  const tokenPath = "/api/v1/workspaces/" + ws.id + "/tokens";
  const actors = await Promise.all([1, 2].map(async () =>
    (await data(await request(tokenPath, "POST"), 201, "Mint scoped actor")).token));
  const base = api + "/workspaces/" + ws.id;
  const locks = base + "/actions/";
  const responses = await Promise.all(actors.map(actor => request(locks + "lock", "POST", undefined, actor)));
  const outcomes = responses.map(response => response.status);
  for (const response of responses) await response.body?.cancel();
  assert.deepEqual([...outcomes].sort(), [200, 409]);
  const active = actors[outcomes.indexOf(200)];
  async function reserve(serial) {
    const bytes = JSON.stringify({ serial, lineage: "poc-fence", version: 4 });
    const digest = createHash("md5").update(bytes).digest("hex");
    const result = await data(await request(base + "/state-versions", "POST", {
      data: { attributes: { serial, lineage: "poc-fence", md5: digest } },
    }, active), 201, "Reserve fenced version");
    return { result, bytes };
  }
  async function put({ result, bytes }) {
    const response = await fetch(result.attributes["hosted-state-upload-url"], { method: "PUT", body: bytes });
    await response.body?.cancel();
    return response.status;
  }
  const first = await reserve(1);
  assert.deepEqual(await Promise.all([put(first), put(first)]), [200, 200]);
  assert.equal((await current(ws.id)).id, first.result.id);
  const stale = await reserve(2);
  await status(await request(locks + "force-unlock", "POST"), 200, "Force unlock");
  await status(await request(locks + "lock", "POST", undefined, active), 200, "Acquire newer fence");
  assert.equal(await put(stale), 409);
  assert.equal((await current(ws.id)).id, first.result.id);
  await status(await request(locks + "unlock", "POST", undefined, active), 200, "Unlock fenced workspace");
  console.log("PASS real D1 lock race, duplicate upload convergence, and rejection of a stale fence");
}

async function boundary() {
  const threshold = 256 * 1024 * 1024;
  const ws = await workspace("boundary", "local");
  const locks = api + "/workspaces/" + ws.id + "/actions/";
  await status(await request(locks + "lock", "POST"), 200, "Acquire lock");
  const start = Buffer.from('{"version":4,"serial":1,"lineage":"hosted-poc","padding":[');
  const finish = Buffer.from("]}");
  const filler = Buffer.from('"' + "x".repeat(65530) + '",');
  function* chunks() {
    yield start;
    let remaining = threshold - start.length - finish.length;
    while (remaining > filler.length + 2) {
      yield filler;
      remaining -= filler.length;
    }
    yield Buffer.from('"' + "y".repeat(remaining - 2) + '"');
    yield finish;
  }
  const md5 = createHash("md5");
  const sha = createHash("sha256");
  for (const chunk of chunks()) {
    md5.update(chunk);
    sha.update(chunk);
  }
  const reserved = await data(await request(api + "/workspaces/" + ws.id + "/state-versions", "POST", {
    data: { attributes: { serial: 1, lineage: "hosted-poc", md5: md5.digest("hex") } },
  }), 201, "Reserve large version");
  const signed = new URL(reserved.attributes["hosted-state-upload-url"]);
  assert.equal(signed.origin, transfer.origin);
  const connection = connect(signed.origin);
  try {
    const stream = connection.request({
      ":method": "PUT", ":path": signed.pathname + signed.search, "content-length": String(threshold),
      "content-type": "application/octet-stream",
    });
    stream.resume();
    const headers = once(stream, "response");
    const end = once(stream, "end");
    Readable.from(chunks()).pipe(stream);
    const [[response]] = await Promise.all([headers, end]);
    assert.equal(response[":status"], 200, "256 MiB transfer did not commit");
  } finally {
    connection.destroy();
  }
  const latest = await current(ws.id);
  assert.equal(latest.id, reserved.id);
  const content = await status(await fetch(latest.attributes["hosted-state-download-url"]), 200, "Download 256 MiB state");
  const received = createHash("sha256");
  let size = 0;
  for await (const chunk of content.body) {
    received.update(chunk);
    size += chunk.length;
  }
  assert.equal(size, threshold);
  assert.equal(received.digest("hex"), sha.digest("hex"));
  await status(await request(locks + "unlock", "POST"), 200, "Release lock");
  console.log("PASS 256 MiB via loopback HTTP/2, signed hosted R2 staging, guarded D1 commit, and verified download");
}

async function gatewayStatus() {
  const response = await status(await request("/api/v1/compute/gateway-status"), 200, "Read Container status");
  return (await response.json()).running;
}

async function waitForGatewayIdle() {
  for (let attempt = 0; attempt < 90; attempt++) {
    if ((await gatewayStatus()) === false) return;
    await delay(2000);
  }
  throw new Error("Gateway Container did not stop after becoming idle");
}

async function stockSeed(marker) {
  const cwd = join(directory, "seed");
  await mkdir(cwd);
  await writeFile(join(cwd, "main.tf"), [
    "locals {",
    '  segment = [for i in range(1024) : "' + marker + '"]',
    "}",
    'resource "terraform_data" "padding" {',
    "  triggers_replace = concat(local.segment, local.segment, local.segment, local.segment)",
    "}",
  ].join("\n"));
  const args = { cwd, env: { ...quiet, HOME: cwd }, timeout: 30_000 };
  await run(tofu, ["init", "-no-color", "-input=false"], args);
  await run(tofu, ["apply", "-no-color", "-input=false", "-auto-approve"], args);
  const { stdout } = await run(tofu, ["state", "pull"], args);
  // `state pull` and the cloud backend use the same compact serializer.
  return stdout.trimEnd() + "\n";
}

async function stockBoundary() {
  const threshold = 256 * 1024 * 1024;
  const marker = "STATE_MIB_FRAME";
  const count = 4096;
  const seed = await stockSeed(marker);
  const segments = seed.split(marker);
  assert.equal(segments.length - 1, count);
  const extra = threshold - Buffer.byteLength(seed);
  const width = marker.length + Math.floor(extra / count);
  const uneven = extra % count;
  function* fixture(header = segments[0]) {
    yield header;
    for (let offset = 0; offset < count; offset++) {
      yield "x".repeat(width + Number(offset < uneven));
      yield segments[offset + 1];
    }
  }
  const statePath = join(directory, "large.tfstate");
  await pipeline(Readable.from(fixture()), createWriteStream(statePath, { mode: 0o600 }));
  const { ws, args } = await stockWorkspace();
  await waitForGatewayIdle();
  console.log("Observed gateway stopped before stock OpenTofu state push");
  const started = performance.now();
  try {
    await run(tofu, ["state", "push", "-no-color", statePath], { ...args, timeout: 480_000 });
  } catch (error) {
    const detail = error.stderr?.replace(/https?:\/\/\S+/g, "[URL]")
      .replace(/[A-Za-z0-9_\-=]{32,}/g, "[value]").replace(/\s+/g, " ").trim().slice(0, 450);
    throw new Error("OpenTofu state push failed" + (detail ? " (" + detail + ")" : ""));
  }
  const elapsedSeconds = ((performance.now() - started) / 1000).toFixed(1);
  assert.equal(await gatewayStatus(), true, "Stock upload did not wake the gateway");
  const latest = await current(ws.id);
  assert.equal(latest.attributes["state-size"], threshold, "Committed state byte count");
  // OpenTofu sets lineage and serial for the first snapshot in a fresh remote workspace.
  const header = segments[0].replace(/"lineage":"[^"]+"/, '"lineage":"' + latest.attributes.lineage + '"')
    .replace(/"serial":\d+/, '"serial":' + latest.attributes.serial);
  const expected = createHash("sha256");
  for (const chunk of fixture(header)) expected.update(chunk);
  const content = await status(await fetch(latest.attributes["hosted-state-download-url"]), 200, "Download stock state");
  const received = createHash("sha256");
  let size = 0;
  for await (const chunk of content.body) {
    received.update(chunk);
    size += chunk.length;
  }
  assert.equal(size, threshold, "Downloaded byte count");
  const expectedSHA256 = expected.digest("hex");
  assert.equal(received.digest("hex"), expectedSHA256, "Downloaded state checksum");
  const prefix = process.env.TP_QUAL_PREFIX ?? "";
  const database = process.env.TP_QUAL_DATABASE_ID ?? "";
  const brokerPath = process.env.TP_QUAL_BROKER_SECRETS ?? "";
  assert.match(prefix, /^terrapod-qual-[a-f0-9]{8,20}$/);
  assert.match(database, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
  assert.equal(control.origin, `https://${prefix}.example.test`);
  assert.match(ws.id, /^ws-[a-f0-9-]{36}$/); assert.match(latest.id, /^sv-[a-f0-9-]{36}$/);
  assert.ok(brokerPath, "The disposable broker root is required to authenticate staged ciphertext");
  const { ENCRYPTION_ROOT } = JSON.parse(await readFile(brokerPath, "utf8"));
  const cf = fileURLToPath(new URL("node_modules/.bin/cf", root));
  const sql = `SELECT s.upload_id,t.wrapped_key,s.plain_size,s.sha256 FROM state_versions s JOIN transfers t ON t.id=s.upload_id WHERE s.id='${latest.id}' AND s.workspace_id='${ws.id}' AND s.committed_at IS NOT NULL`;
  const { stdout } = await run(cf, ["d1", "raw", database, "--sql", sql], { timeout: 30000, maxBuffer: 65536 });
  const rows = JSON.parse(stdout)?.[0]?.results?.rows;
  assert.equal(rows?.length, 1, "Committed upload receipt is missing");
  const [upload, wrapped, recordedSize, recordedSHA256] = rows[0];
  assert.equal(recordedSize, threshold); assert.equal(recordedSHA256, expectedSHA256);
  const staged = await verifyStagedState({ account: credentials.R2_ACCOUNT_ID, bucket: `${prefix}-state-staging`,
    workspace: ws.id, version: latest.id, upload, wrapped, root: ENCRYPTION_ROOT,
    accessKeyId: credentials.R2_STAGING_ACCESS_KEY_ID, secretAccessKey: credentials.R2_STAGING_SECRET_ACCESS_KEY,
    sessionToken: credentials.R2_STAGING_SESSION_TOKEN, expectedSize: threshold, expectedSHA256 });
  const receipt = { version: latest.id, workspace: ws.id, upload, size, seconds: Number(elapsedSeconds), staged,
    stoppedBeforeUpload: true, runningAfterUpload: true, stoppedAfterUpload: false };
  await waitForGatewayIdle();
  receipt.stoppedAfterUpload = true;
  if (process.env.TP_BOUNDARY_RECEIPT) {
    await writeFile(process.env.TP_BOUNDARY_RECEIPT, JSON.stringify(receipt, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  }
  console.log(JSON.stringify(receipt));
  console.log("PASS cold stock OpenTofu 256 MiB push, decrypted download, and gateway scale-to-zero");
}

try {
  if (!spectrum) {
    const executable = join(directory, "transfer");
    await run("go", ["build", "-o", executable, "."], {
      cwd: new URL("transfer", root),
      env: { ...process.env, GOCACHE: process.env.GOCACHE ?? join(directory, "go-cache") },
    });
    gateway = spawn(executable, [], {
      env: { TP_CONTROL_URL: control.origin, TP_TRANSFER_TOKEN: TRANSFER_TOKEN, TP_LISTEN: transfer.host },
      stdio: "ignore",
    });
  }
  await ready(new URL("/readyz", control), 200);
  if (selected !== "stock-boundary") await ready(new URL("/readyz", transfer), 204);
  if (["all", "stock"].includes(selected)) await stockClient();
  if (["all", "managed"].includes(selected)) await managed();
  if (["all", "fencing"].includes(selected)) await fencing();
  if (["all", "boundary"].includes(selected) && !spectrum) await boundary();
  if (["all", "stock-boundary"].includes(selected) && spectrum) await stockBoundary();
} catch (error) {
  // Do not print request URLs, generated credentials, or potentially sensitive CLI output.
  console.error("Hosted PoC failed:", error.code && error.code !== "ERR_ASSERTION" ? String(error.code) : error.message);
  process.exitCode = 1;
} finally {
  if (gateway?.exitCode === null) {
    const exited = once(gateway, "exit");
    gateway.kill();
    await exited;
  }
  await rm(directory, { recursive: true, force: true });
}

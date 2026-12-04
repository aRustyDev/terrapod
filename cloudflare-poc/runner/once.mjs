import { spawn } from "node:child_process";
import { constants, createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { initializeConfiguration, prepareConfiguration } from "./configuration.mjs";

const control = new URL(process.env.TP_CONTROL_URL ?? process.env.TP_API_URL);
const allowLocal = process.env.TP_ALLOW_LOCAL_HTTP === "true";
if (control.protocol !== "https:" && !(allowLocal && control.protocol === "http:" && control.hostname === "127.0.0.1")) {
  throw new Error("Insecure control plane");
}
const token = process.env.TP_RUNNER_TOKEN;
const jobToken = process.env.TP_AUTH_TOKEN;
const tofu = process.env.TP_TOFU_BIN;
if ((!token && !jobToken) || !tofu) throw new Error("A runner credential and TP_TOFU_BIN are required");

async function request(path, bearer, options = {}) {
  const headers = new Headers(options.headers);
  headers.set("authorization", "Bearer " + bearer);
  return fetch(new URL(path, control), { ...options, headers, redirect: "error" });
}

async function expected(response, status, operation) {
  if (response.status !== status) {
    await response.body?.cancel();
    throw new Error(operation + " failed with HTTP " + response.status);
  }
  return response;
}

async function writeArtifact(response, file) {
  await expected(response, 200, "Read run artifact");
  await writeFile(file, Readable.fromWeb(response.body), { mode: 0o600 });
}

function createLog() {
  const chunks = [];
  const secrets = new Set();
  const limit = 4 * 1024 * 1024 - 64;
  let size = 0;
  let truncated = false;
  return {
    add(chunk) {
      const available = Math.max(0, limit - size);
      if (chunk.length > available) truncated = true;
      if (available) {
        const accepted = chunk.subarray(0, available);
        chunks.push(accepted);
        size += accepted.length;
      }
    },
    protect(value) {
      if (value.length) {
        secrets.add(value);
        secrets.add(JSON.stringify(value).slice(1, -1));
      }
    },
    bytes() {
      let text = Buffer.concat(chunks).toString("utf8");
      for (const secret of [...secrets].sort((a, b) => b.length - a.length)) text = text.split(secret).join("[REDACTED]");
      if (truncated) text += "\n[Log truncated]\n";
      return Buffer.from(text).subarray(0, 4 * 1024 * 1024);
    },
  };
}

async function publishLog(path, token, log) {
  const bytes = log.bytes();
  if (!bytes.length) return;
  const response = await request(path + "log", token, {
    method: "PUT", headers: { "content-type": "text/plain" }, body: bytes,
  });
  await expected(response, 204, "Publish run log");
}

async function execute(directory, args, lease, variables = {}, log) {
  const liveness = "/internal/runner/runs/" + lease.id + "/liveness";
  await expected(await request(liveness, lease.token, { signal: AbortSignal.timeout(4000) }), 204, "Check active attempt");
  return await new Promise((resolve, reject) => {
    const child = spawn(tofu, args, {
      cwd: directory,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: directory, TF_IN_AUTOMATION: "1", CHECKPOINT_DISABLE: "1",
        ...variables,
      },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10 * 60 * 1000,
    });
    child.stdout.on("data", chunk => log.add(chunk));
    child.stderr.on("data", chunk => log.add(chunk));
    let stopped = false;
    let checksFailed = 0;
    let checking = false;
    let terminate;
    const timer = setInterval(async () => {
      if (checking || stopped) return;
      checking = true;
      try {
        const response = await request(liveness, lease.token, {
          signal: AbortSignal.timeout(2000),
        });
        if (response.status === 409 || response.status === 401) stopped = true;
        checksFailed = response.status === 204 ? 0 : checksFailed + 1;
      } catch {
        checksFailed += 1;
      } finally {
        checking = false;
      }
      if (stopped || checksFailed >= 3) {
        stopped = true;
        child.kill("SIGINT");
        terminate = setTimeout(() => child.kill("SIGKILL"), 10_000);
      }
    }, 3000);
    function stopChecking() {
      clearInterval(timer);
      clearTimeout(terminate);
    }
    child.once("error", error => {
      stopChecking();
      reject(error);
    });
    child.once("close", result => {
      stopChecking();
      if (!stopped && (result === 0 || (result === 2 && args.includes("-detailed-exitcode")))) resolve(result);
      else reject(new Error("OpenTofu " + args[0] + " failed"));
    });
  });
}

async function settleApplied(path, token, receipt) {
  const complete = await request(path + "complete", token, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(receipt),
  });
  await expected(complete, 200, "Complete run");
  if ((await complete.json()).data.attributes.status !== "applied") throw new Error("Run did not settle as applied");
}

async function stateFingerprints(source) {
  const bytesDigest = createHash("sha256");
  const contentDigest = createHash("sha256");
  let quoted = false;
  let escaped = false;
  for await (const bytes of source) {
    bytesDigest.update(bytes);
    const compact = Buffer.allocUnsafe(bytes.length);
    let length = 0;
    // OpenTofu can reformat a state file without advancing its serial.
    for (const byte of bytes) {
      if (!quoted && (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d)) continue;
      compact[length++] = byte;
      if (escaped) escaped = false;
      else if (quoted && byte === 0x5c) escaped = true;
      else if (byte === 0x22) quoted = !quoted;
    }
    contentDigest.update(compact.subarray(0, length));
  }
  return { raw: bytesDigest.digest("hex"), content: contentDigest.digest("hex") };
}

async function perform(lease, directory, log) {
  const path = "/internal/runner/runs/" + lease.id + "/";
  const configDownload = join(directory, "configuration-download");
  await writeArtifact(await request(path + "config", lease.token), configDownload);
  directory = await prepareConfiguration(configDownload, directory, lease.workingDirectory ?? lease["working-directory"] ?? "");
  const statePath = join(directory, "terraform.tfstate");
  let baseline;
  if (lease.hasState) {
    await writeArtifact(await request(path + "state", lease.token), statePath);
    if (lease.phase === "apply") baseline = await stateFingerprints(createReadStream(statePath));
  }
  await initializeConfiguration(directory, () => execute(directory, ["init", "-no-color", "-input=false"], lease, {}, log));
  const planFile = join(directory, "approved.tfplan");
  if (lease.phase === "plan") {
    const args = ["plan", "-detailed-exitcode", "-no-color", "-input=false", "-out=approved.tfplan"];
    if (lease.isDestroy) args.push("-destroy");
    if (lease.refreshOnly) args.push("-refresh-only");
    if (lease.refresh === false) args.push("-refresh=false");
    for (const target of lease.targets ?? []) args.push("-target=" + target);
    for (const replacement of lease.replacements ?? []) args.push("-replace=" + replacement);
    const exitCode = await execute(directory, args, lease, {}, log);
    await publishLog(path, lease.token, log);
    const plan = await readFile(planFile);
    const response = await request(path + "plan", lease.token, {
      method: "PUT", headers: { "content-type": "application/octet-stream", "x-terrapod-plan-has-changes": exitCode === 2 ? "1" : "0" }, body: plan,
    });
    await expected(response, 200, "Publish plan");
    await response.body?.cancel();
    return;
  }
  if (lease.phase !== "apply") throw new Error("Invalid claim phase");
  await writeArtifact(await request(path + "plan", lease.token), planFile);
  const plan = await readFile(planFile);
  if (createHash("sha256").update(plan).digest("hex") !== lease.planDigest) throw new Error("Approved plan digest differs");
  const secrets = await request(path + "secrets", lease.token);
  const variables = {};
  if (secrets.status !== 204) {
    await expected(secrets, 200, "Resolve apply secrets");
    for (const [key, value] of Object.entries(await secrets.json())) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error("Invalid OpenTofu secret variable name");
      variables["TF_VAR_" + key] = typeof value === "string" ? value : JSON.stringify(value);
      log.protect(variables["TF_VAR_" + key]);
    }
  }
  await execute(directory, ["apply", "-no-color", "-input=false", "approved.tfplan"], lease, variables, log);
  // Preserve resulting state even if the optional log upload fails.
  await publishLog(path, lease.token, log).catch(() => console.error("Run log upload failed"));

  const handle = await open(statePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    await publishAppliedState(lease, path, handle, baseline);
  } finally {
    await handle.close();
  }
}

async function publishAppliedState(lease, path, handle, baseline) {
  const metadata = await handle.stat();
  if (!metadata.isFile() || metadata.size === 0 || metadata.size > 256 * 1024 * 1024) {
    throw new Error("Expected a regular nonempty state file within TerraPod's 256 MiB upload limit");
  }
  const size = metadata.size;
  const stream = () => handle.createReadStream({ start: 0, end: size - 1, autoClose: false });
  if (baseline && (await stateFingerprints(stream())).content === baseline.content) {
    if (!lease.stateGateway) throw new Error("The trusted state comparison gateway is not configured");
    const gateway = new URL(lease.stateGateway);
    if (gateway.protocol !== "https:" && !(allowLocal && gateway.protocol === "http:" && gateway.hostname === "127.0.0.1")) {
      throw new Error("Insecure state comparison gateway");
    }
    const proof = await fetch(new URL("/api/v1/runs/" + lease.id + "/artifacts/state", gateway), {
      method: "PUT", headers: { authorization: "Bearer " + lease.token, "content-length": String(size) },
      body: stream(), duplex: "half", redirect: "error",
    });
    await expected(proof, 200, "Verify unchanged state");
    await proof.body?.cancel();
    await settleApplied(path, lease.token, { outcome: "unchanged", "state-sha256": baseline.raw });
    return;
  }
  const state = Buffer.allocUnsafe(size);
  for (let offset = 0; offset < size;) {
    const { bytesRead } = await handle.read(state, offset, size - offset, offset);
    if (bytesRead === 0) throw new Error("State file was truncated during publication");
    offset += bytesRead;
  }
  const { serial, lineage } = JSON.parse(state);
  const md5 = createHash("md5").update(state).digest("hex");
  const reserved = await request("/api/tfe/v2/workspaces/" + lease.workspace + "/state-versions", lease.token, {
    method: "POST", headers: { "content-type": "application/vnd.api+json" },
    body: JSON.stringify({ data: { type: "state-versions", attributes: { serial, lineage, md5 } } }),
  });
  await expected(reserved, 201, "Reserve resulting state");
  const version = (await reserved.json()).data;
  const uploadURL = new URL(version.attributes["hosted-state-upload-url"]);
  if (uploadURL.protocol !== "https:" && !(allowLocal && uploadURL.protocol === "http:" && uploadURL.hostname === "127.0.0.1")) {
    throw new Error("Insecure transfer origin");
  }
  const trustedOrigin = new URL(lease.stateUploadOrigin ?? lease.stateGateway ?? control).origin;
  if (uploadURL.origin !== trustedOrigin || uploadURL.username || uploadURL.password || uploadURL.hash ||
      !/^\/api\/tfe\/v2\/state-versions\/sv-[a-f0-9-]{36}\/content$/.test(uploadURL.pathname)) {
    throw new Error("Unexpected state transfer destination");
  }
  let transfer;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      transfer = await fetch(uploadURL, { method: "PUT", body: state, redirect: "error" });
      if (transfer.ok || (transfer.status < 500 && transfer.status !== 408)) break;
      await transfer.body?.cancel();
      transfer = undefined;
    } catch {
      transfer = undefined;
    }
    if (attempt < 5) {
      await expected(await request(path + "liveness", lease.token, { signal: AbortSignal.timeout(4000) }), 204, "Check active attempt");
      await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
    }
  }
  if (!transfer) throw new Error("Publish resulting state failed after retries");
  await expected(transfer, 200, "Publish resulting state");
  await transfer.body?.cancel();
  await settleApplied(path, lease.token, { outcome: "success" });
}

const assignment = {};
if (process.env.TP_RUN_ID) assignment["x-terrapod-run"] = process.env.TP_RUN_ID;
if (process.env.TP_RUN_PHASE) assignment["x-terrapod-phase"] = process.env.TP_RUN_PHASE;
let claim;
if (jobToken) {
  const jobID = "run-" + process.env.TP_RUN_ID?.replace(/^run-/, "");
  if (!/^run-[a-f0-9-]{36}$/.test(jobID)) throw new Error("Invalid Job run ID");
  claim = await request("/internal/runner/runs/" + jobID + "/assignment", jobToken);
} else {
  claim = await request("/internal/runner/claim", token, { method: "POST", headers: assignment });
}
if (claim.status !== 204) {
  await expected(claim, 200, "Claim run");
  const lease = await claim.json();
  if (jobToken && lease.phase !== process.env.TP_PHASE) throw new Error("Job lease phase differs");
  const directory = await mkdtemp(join(tmpdir(), "terrapod-run-"));
  await chmod(directory, 0o700);
  const log = createLog();
  try {
    await perform(lease, directory, log);
  } catch (error) {
    await publishLog("/internal/runner/runs/" + lease.id + "/", lease.token, log).catch(() => undefined);
    const response = await request("/internal/runner/runs/" + lease.id + "/complete", lease.token, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ outcome: "failure" }),
    }).catch(() => undefined);
    await response?.body?.cancel();
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

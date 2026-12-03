import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const api = "/api/tfe/v2";
const sha256 = value => createHash("sha256").update(value).digest("hex");

function configuration(plan, apply) {
  const verify = hash => `import hashlib, json, os, sys
token = os.environ.get("CLOUDFLARE_API_TOKEN", "")
if hashlib.sha256(token.encode()).hexdigest() != "${hash}":
    sys.exit("Incorrect phase credential")`;
  const planProbe = verify(sha256(plan)) + '\njson.load(sys.stdin)\nprint(json.dumps({"verified": "true"}))';
  const applyProbe = verify(sha256(apply)) + '\nprint("apply-phase-observed")\nprint(token)';
  return `terraform {
  required_providers {
    external = {
      source = "hashicorp/external"
      version = "= 2.3.5"
    }
  }
}

data "external" "plan_probe" {
  program = ["/usr/bin/python3", "-c", ${JSON.stringify(planProbe)}]
}

resource "terraform_data" "fixture" {
  input = data.external.plan_probe.result.verified
  provisioner "local-exec" {
    interpreter = ["/usr/bin/python3", "-c"]
    command     = ${JSON.stringify(applyProbe)}
  }
}
`;
}

async function main() {
  const [secretsPath] = process.argv.slice(2);
  const prefix = process.env.TP_SOPS_FIXTURE_PREFIX ?? "";
  const subdomain = process.env.TP_SOPS_FIXTURE_SUBDOMAIN ?? "";
  const sops = process.env.TP_SOPS_BIN;
  assert.ok(secretsPath && sops, "Supply a private control secrets JSON and TP_SOPS_BIN");
  assert.match(prefix, /^terrapod-sops-[a-f0-9]{8,20}$/);
  assert.match(subdomain, /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
  const origin = `https://${prefix}-control.${subdomain}.workers.dev`;
  const file = await stat(secretsPath);
  assert.ok(file.isFile() && (file.mode & 0o077) === 0, "The fixture secrets JSON must be private");
  const { ADMIN_TOKEN: admin } = JSON.parse(await readFile(secretsPath, "utf8"));
  assert.ok(typeof admin === "string" && admin.length >= 32, "Fixture admin secret is unavailable");
  const plan = randomBytes(32).toString("hex");
  const apply = randomBytes(32).toString("hex");

  function request(path, method = "GET", value, authorization = true) {
    const url = new URL(path, origin);
    assert.ok(url.origin === origin, "Response linked to a different origin");
    const headers = new Headers();
    if (authorization) headers.set("authorization", "Bearer " + admin);
    if (value !== undefined) headers.set("content-type", "application/json");
    return fetch(url, { method, headers, body: value === undefined ? undefined : JSON.stringify(value),
      redirect: "error", signal: AbortSignal.timeout(20_000) });
  }

  async function response(path, expected, label, method, value, authorization) {
    const result = await request(path, method, value, authorization);
    if (result.status !== expected) {
      await result.body?.cancel();
      throw new Error(`${label} returned HTTP ${result.status} (expected ${expected})`);
    }
    return result;
  }

  async function data(path, expected, label, method, value) {
    return (await (await response(path, expected, label, method, value)).json()).data;
  }

  function withoutCanaries(content, label) {
    assert.ok(!content.includes(plan) && !content.includes(apply), `${label} contains a plaintext canary`);
  }

  const ready = await response("/readyz", 200, "Fixture readiness", "GET", undefined, false);
  await ready.body?.cancel();
  const { recipient } = await (await response("/api/v1/secrets/recipient", 200, "Fixture recipient")).json();
  assert.match(recipient, /^age1[a-z0-9]{58}$/);
  const workspace = await data(api + "/organizations/default/workspaces", 201, "Create fixture workspace", "POST", {
    data: { attributes: { name: "sops-" + randomBytes(8).toString("hex"), "execution-mode": "remote" } },
  });

  const directory = await mkdtemp(join(tmpdir(), "terrapod-hosted-sops-"));
  async function storeSecret(phase, canary) {
    const source = join(directory, phase + ".json");
    await writeFile(source, JSON.stringify({ CLOUDFLARE_API_TOKEN: canary }), { mode: 0o600, flag: "wx" });
    try {
      let document;
      try {
        ({ stdout: document } = await exec(sops, ["--encrypt", "--age", recipient, source], {
          env: { HOME: directory, PATH: process.env.PATH }, timeout: 30_000, maxBuffer: 64 * 1024,
        }));
      } catch {
        throw new Error(`SOPS encryption failed for ${phase}`);
      }
      withoutCanaries(document, "SOPS ciphertext");
      const version = await data(`/api/v1/workspaces/${workspace.id}/secret-versions`, 201,
        `Store ${phase} ciphertext`, "POST", { name: phase, delivery: phase + "-env", document });
      return version.id;
    } finally {
      await rm(source, { force: true });
    }
  }

  let planVersion, applyVersion;
  try {
    planVersion = await storeSecret("plan", plan);
    applyVersion = await storeSecret("apply", apply);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }

  const created = await data(`/api/v1/workspaces/${workspace.id}/managed-runs`, 201, "Queue hosted run", "POST", {
    configuration: configuration(plan, apply), "runner-policy": "hosted",
    "plan-secret": planVersion, "apply-secret": applyVersion,
  });
  assert.match(created.id, /^run-[a-f0-9-]{36}$/);
  const path = "/api/v1/runs/" + created.id;
  console.log(JSON.stringify({ check: "hosted-sops", status: "queued", workspace: workspace.id, run: created.id }));

  async function waitForRun(expected, pending) {
    const deadline = Date.now() + 360_000;
    while (Date.now() < deadline) {
      const item = await data(path, 200, "Read hosted run");
      const status = item.attributes.status;
      if (status === expected) return item;
      assert.ok(pending.includes(status), "Unexpected run status " + status);
      await delay(2000);
    }
    throw new Error("Hosted run did not reach " + expected);
  }

  const planned = await waitForRun("planned", ["queued", "planning"]);
  const digest = planned.attributes["plan-digest"];
  assert.match(digest, /^[a-f0-9]{64}$/);
  await data(path + "/actions/apply", 200, "Approve exact plan", "POST", { "plan-digest": digest });
  await waitForRun("applied", ["apply_queued", "applying"]);

  const state = await data(`${api}/workspaces/${workspace.id}/current-state-version`, 200, "Read fixture state version");
  const stateText = await (await response(state.attributes["hosted-state-download-url"], 200, "Download fixture state",
    "GET", undefined, false)).text();
  withoutCanaries(stateText, "Committed state");
  const fixture = JSON.parse(stateText).resources.find(resource => resource.type === "terraform_data");
  assert.equal(fixture?.instances[0]?.attributes?.input?.value, "true", "Plan subprocess did not verify the plan canary");

  const id = created.id.slice(4);
  for (const [segment, phase] of [["plans", "plan"], ["applies", "apply"]]) {
    const log = await (await response(`${api}/${segment}/${phase}-${id}/log`, 200, `Read ${phase} log`)).text();
    withoutCanaries(log, `${phase} log`);
    if (phase === "apply") {
      assert.ok(log.includes("apply-phase-observed") && log.includes("[REDACTED]"), "Apply subprocess marker or redaction missing");
    }
  }

  console.log(JSON.stringify({ check: "hosted-sops", status: "passed", workspace: workspace.id, run: created.id,
    version: state.id, planSecretVersion: planVersion, applySecretVersion: applyVersion }));
}

main().catch(error => {
  console.error("Hosted SOPS fixture failed:", error.message);
  process.exitCode = 1;
});

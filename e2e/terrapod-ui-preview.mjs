import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";

const execute = promisify(execFile);
const [directory] = process.argv.slice(2);
assert.ok(directory, "Supply the private UI fixture directory");
const { web, name, id, serial, sha256 } = JSON.parse(await readFile(join(directory, "workspace.json"), "utf8"));
const { credentials } = JSON.parse(await readFile(join(directory, "login.json"), "utf8"));
assert.match(web, /^https:\/\/terrapod-ui-[a-f0-9]{8,12}-web\.[a-z0-9-]+\.workers\.dev$/);
assert.match(id, /^ws-[a-f0-9-]{36}$/);
const workspaceURL = new URL("/workspaces/" + id, web);
const statePath = "/api/v1/workspaces/" + id + "/current-state-version";

let phase = "start Chromium";
const watchdog = setTimeout(() => {
  console.error("Smoke test exceeded its 8-minute deadline in phase:", phase);
  process.exit(1);
}, 480_000);
// Report a stuck process if a handle outlives the test. The watchdog itself
// must not keep a successful invocation open.
watchdog.unref();

async function step(label, action, timeout = 35_000) {
  phase = label;
  console.log("START", phase);
  let timer;
  try {
    return await Promise.race([
      action(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label + " timed out after " + timeout + " ms")), timeout);
      }),
    ]);
  } catch (error) {
    throw new Error(label + " failed", { cause: error });
  } finally {
    clearTimeout(timer);
  }
}

async function login(browser, username) {
  return step("sign in as " + username, async () => {
    const page = await browser.newPage({ locale: "en-US", acceptDownloads: true });
    page.setDefaultTimeout(20_000);
    await page.goto(new URL("/workspaces", web).href);
    await page.getByRole("button", { name: /sign in with keycloak/i }).click();
    await page.locator("#username").fill(username);
    await page.locator("#password").fill(credentials[username]);
    await page.locator("#kc-login").click();
    await page.waitForURL(web + "/workspaces");
    await execute(process.execPath, [
      fileURLToPath(new URL("../cloudflare-poc/deploy/ui-fixture.mjs", import.meta.url)),
      "grant", directory, username,
    ], { timeout: 15_000 });
    await page.reload();
    await expect(page.getByRole("link", { name, exact: true })).toBeVisible({ timeout: 15_000 });
    const token = await page.evaluate(() => JSON.parse(localStorage.getItem("terrapod_auth") ?? "{}").token);
    assert.ok(typeof token === "string" && token.length > 0, "Browser session has no bearer token");
    return { page, token };
  }, 55_000);
}

function api(path, token, { method = "GET", signal } = {}) {
  const timeout = AbortSignal.timeout(10_000);
  return fetch(new URL(path, web), {
    method,
    headers: { authorization: "Bearer " + token },
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
}

async function readResource(path, token, signal) {
  const response = await api(path, token, { signal });
  assert.equal(response.status, 200, "GET " + path);
  return (await response.json()).data;
}

async function waitForApply(runPath, token) {
  const signal = AbortSignal.timeout(150_000);
  let status = "unknown";
  try {
    for (;;) {
      const run = await readResource(runPath, token, signal);
      status = run.attributes.status;
      if (status === "applied") return;
      assert.ok(["planned", "confirmed", "applying"].includes(status), "Unexpected run status " + status);
      await delay(1500, undefined, { signal });
    }
  } catch (error) {
    throw new Error("Apply did not complete. Latest run status was " + status, { cause: error });
  }
}

let browser;
let approval;
try {
  browser = await step("start Chromium", () => chromium.launch({
    timeout: 20_000,
    ...(process.env.TP_CHROMIUM_PATH ? { executablePath: process.env.TP_CHROMIUM_PATH } : {}),
  }));
  const { page: approver, token } = await login(browser, "approver");
  await step("follow workspace link and verify seeded state download", async () => {
    await approver.getByRole("link", { name, exact: true }).click();
    await approver.waitForURL(workspaceURL.href + "**");
    await approver.goto(workspaceURL.href + "?tab=state");
    const [downloaded] = await Promise.all([
      approver.waitForEvent("download"),
      approver.getByRole("button", { name: "Download", exact: true }).first().click(),
    ]);
    assert.equal(createHash("sha256").update(await readFile(await downloaded.path())).digest("hex"), sha256);
  });
  const baseline = await step("read the current seeded state version", () => readResource(statePath, token));
  assert.equal(baseline.attributes.serial, serial, "Smoke requires a freshly seeded workspace");
  assert.equal(baseline.attributes.status, "finalized");

  const runID = await step("queue an OpenTofu run from the browser", async () => {
    await approver.goto(workspaceURL.href + "?tab=runs");
    const [response] = await Promise.all([
      approver.waitForResponse(item => item.url() === web + "/api/v1/runs" && item.request().method() === "POST"),
      approver.getByRole("button", { name: "Plan + apply", exact: true }).first().click(),
    ]);
    assert.equal(response.status(), 201);
    return (await response.json()).data.id;
  });
  assert.match(runID, /^run-[a-f0-9-]{36}$/);
  const runURL = workspaceURL.href + "/runs/" + runID;
  const runPath = "/api/v1/runs/" + runID;
  const actionPath = runPath + "/actions/apply";
  const approve = approver.getByRole("button", { name: "Confirm & Apply", exact: true });
  await step("open the run deep link and verify the real plan log", async () => {
    await approver.goto(runURL + "?view=plan");
    await expect(approve).toBeVisible({ timeout: 180_000 });
    await expect(approver.getByText(/terraform_data\.preview/).filter({ visible: true }).first()).toBeVisible({ timeout: 20_000 });
  }, 215_000);

  const { page: viewer, token: viewerToken } = await login(browser, "viewer");
  const denied = await step("verify the viewer cannot approve the planned run", async () => {
    await viewer.goto(runURL);
    const response = await api(actionPath, viewerToken, { method: "POST" });
    await response.body?.cancel();
    assert.equal(response.status, 403);
    return response.status;
  });
  await step("submit approval from the browser and verify HTTP 200", async () => {
    const [response] = await Promise.all([
      approver.waitForResponse(item => item.url() === web + actionPath && item.request().method() === "POST"),
      approve.click(),
    ]);
    assert.equal(response.status(), 200);
  });
  approval = { token, runID, runPath, baseline, denied };
} finally {
  if (browser) await step("close Chromium and its event streams", () => browser.close(), 20_000);
}

// Approval can trigger live log and event requests. Poll with the same scoped
// session over ordinary HTTP after closing the browser, with bounded reads.
const { token, runID, runPath, baseline, denied } = approval;
await step("wait for the approved run to apply", () => waitForApply(runPath, token), 155_000);
const committed = await step("verify the newly committed state and its contents", async () => {
  const state = await readResource(statePath, token);
  assert.notEqual(state.id, baseline.id, "The apply must commit a new state version");
  assert.equal(state.attributes.status, "finalized");
  assert.equal(state.attributes.serial, serial + 1);
  assert.equal(state.attributes.lineage, baseline.attributes.lineage);
  assert.match(state.id, /^sv-[a-f0-9-]{36}$/);
  const response = await api("/api/v1/state-versions/" + state.id + "/download", token);
  assert.equal(response.status, 200, "download committed state");
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(createHash("md5").update(bytes).digest("hex"), state.attributes.md5);
  const data = JSON.parse(bytes);
  assert.equal(data.lineage, state.attributes.lineage);
  assert.equal(data.serial, state.attributes.serial);
  assert.ok(data.resources.some(resource => resource.type === "terraform_data" && resource.name === "preview"),
    "Committed state is missing the fixture resource");
  return { id: state.id, serial: data.serial, sha256: createHash("sha256").update(bytes).digest("hex") };
});
phase = "exit";
console.log(JSON.stringify({ check: "terrapod-ui-preview", url: web, workspace: id, run: runID,
  status: "applied", state: committed, seededStateSha256: sha256, unauthorizedApproval: denied }));

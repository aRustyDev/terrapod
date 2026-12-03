import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { chromium, expect } from "@playwright/test";

const [directory] = process.argv.slice(2);
assert.ok(directory, "Supply the private UI fixture directory");
const { web, name, id, sha256 } = JSON.parse(await readFile(join(directory, "workspace.json"), "utf8"));
const { credentials } = JSON.parse(await readFile(join(directory, "login.json"), "utf8"));
assert.match(web, /^https:\/\/terrapod-ui-[a-f0-9]{8,12}-web\.[a-z0-9-]+\.workers\.dev$/);
const workspaceURL = new URL("/workspaces/" + id, web);
const browser = await chromium.launch({
  ...(process.env.TP_CHROMIUM_PATH ? { executablePath: process.env.TP_CHROMIUM_PATH } : {}),
});
async function login(username) {
  const page = await browser.newPage({ locale: "en-US", acceptDownloads: true });
  await page.goto(new URL("/workspaces", web).href);
  await page.getByRole("button", { name: /sign in with keycloak/i }).click();
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(credentials[username]);
  await page.locator("#kc-login").click();
  await page.waitForURL(web + "/workspaces", { timeout: 30_000 });
  execFileSync(process.execPath, [new URL("../cloudflare-poc/deploy/ui-fixture.mjs", import.meta.url).pathname,
    "grant", directory, username], { stdio: "inherit" });
  await page.reload();
  await expect(page.getByRole("link", { name, exact: true })).toBeVisible({ timeout: 20_000 });
  return page;
}
try {
  const approver = await login("approver");
  const workspaceLink = approver.getByRole("link", { name, exact: true });
  await workspaceLink.click();
  await approver.waitForURL(workspaceURL.href + "**");
  await approver.goto(workspaceURL.href + "?tab=state");
  const download = approver.waitForEvent("download");
  await approver.getByRole("button", { name: "Download", exact: true }).first().click();
  const downloaded = await download;
  assert.equal(createHash("sha256").update(await readFile(await downloaded.path())).digest("hex"), sha256);
  console.log("PASS OIDC, workspace deep link, state history and download hash");

  await approver.goto(workspaceURL.href + "?tab=runs");
  const queued = approver.waitForResponse(response =>
    response.url() === web + "/api/v1/runs" && response.request().method() === "POST");
  await approver.getByRole("button", { name: "Plan + apply", exact: true }).first().click();
  const queueResponse = await queued;
  assert.equal(queueResponse.status(), 201);
  const runID = (await queueResponse.json()).data.id;
  const runURL = workspaceURL.href + "/runs/" + runID;
  await approver.goto(runURL + "?view=plan");
  const approve = approver.getByRole("button", { name: "Confirm & Apply", exact: true });
  await expect(approve).toBeVisible({ timeout: 180_000 });
  await expect(approver.getByText(/terraform_data\.preview/).filter({ visible: true }).first()).toBeVisible({ timeout: 30_000 });
  console.log("PASS run queued through the UI, deep-linked and real plan log visible");

  const viewer = await login("viewer");
  await viewer.goto(runURL);
  const actionPath = "/api/v1/runs/" + runID + "/actions/apply";
  const denied = await viewer.evaluate(async path => {
    const { token } = JSON.parse(localStorage.getItem("terrapod_auth"));
    return (await fetch(path, { method: "POST", headers: { authorization: "Bearer " + token } })).status;
  }, actionPath);
  assert.equal(denied, 403);
  const approved = approver.waitForResponse(response =>
    response.url() === web + actionPath && response.request().method() === "POST");
  await approve.click();
  const applyResponse = await approved;
  assert.equal(applyResponse.status(), 200);
  assert.equal((await applyResponse.json()).data.id, runID);
  const persisted = await approver.evaluate(async id => {
    const { token } = JSON.parse(localStorage.getItem("terrapod_auth"));
    const response = await fetch("/api/v1/runs/" + id, { headers: { authorization: "Bearer " + token } });
    return (await response.json()).data.attributes.status;
  }, runID);
  assert.ok(["confirmed", "applying", "applied"].includes(persisted), "approval was not persisted");
  console.log(JSON.stringify({ check: "terrapod-ui-preview", url: web, workspace: id, run: runID,
    persisted, stateSha256: sha256, unauthorizedApproval: denied }));
} finally {
  await browser.close();
}

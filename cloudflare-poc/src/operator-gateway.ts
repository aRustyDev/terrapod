import { body, HttpError, json, requireBearer, string } from "./http";
import { findOperatorReceipt, previewOperatorState, reserveOperatorState, type OperatorIdentity } from "./operator-state";
import type { Run } from "./runs";
import { createHash } from "node:crypto";

interface GatewayEnv { DB: D1Database; TRANSFER_TOKEN?: string }
export interface OperatorGatewayCallbacks {
  // Must authenticate the exact bearer and require current state:write for workspace.
  authenticate(authorization: string, workspace: string, sourceRead?: boolean): Promise<OperatorIdentity>;
  // Must issue the existing upload grant for the pending version and expiry.
  uploadGrant(version: string, expires: number): string;
  // Must recheck authorization and version/workspace ownership before returning data.
  result(authorization: string, workspace: string, version: string): Promise<unknown>;
  sourceWorkspace?(version: string): Promise<string>;
  source?(authorization: string, workspace: string, version: string): Promise<Response>;
}

export interface RunnerGatewayCallbacks {
  authenticate(authorization: string, run: string): Promise<Run>;
  uploadGrant(version: string, expires: number): string;
  baseline(authorization: string, run: Run): Promise<Response>;
}

export async function runnerGatewayRoute(request: Request, env: GatewayEnv, callbacks: RunnerGatewayCallbacks): Promise<Response | null> {
  const match = /^\/internal\/state-gateway\/runs\/(run-[a-f0-9-]{36})\/(authorize|reserve|baseline|unchanged)$/.exec(new URL(request.url).pathname);
  if (!match) return null;
  if (request.method !== "POST") throw new HttpError(405, "Method not allowed");
  requireBearer(request, env.TRANSFER_TOKEN);
  const input = await body(request, 4096);
  const authorization = string(input.authorization, /^Bearer [^\s]{1,249}$/, "authorization");
  const run = await callbacks.authenticate(authorization, match[1]);
  if (run.status !== "applying" || run.plan_only || !run.lease_hash || !run.lease_nonce) throw new HttpError(403, "An active apply lease is required");
  const actor = "run:" + run.id;
  const active = "r.id = ? AND r.workspace_id = w.id AND r.status = 'applying' AND r.plan_only = 0" +
    " AND r.lease_hash = ? AND r.lease_nonce = ? AND r.lease_expires > unixepoch()" +
    " AND w.deleted_at IS NULL AND w.state_diverged = 0 AND w.execution_mode = 'remote' AND w.lock_owner = 'run:' || r.id";
  if (match[2] === "authorize") {
    const row = await env.DB.prepare("SELECT w.latest_version, w.fence FROM managed_runs r JOIN workspaces w ON w.id = r.workspace_id WHERE " + active)
      .bind(run.id, run.lease_hash, run.lease_nonce).first<{ latest_version: string | null; fence: number }>();
    if (!row) throw new HttpError(409, "Apply lease changed");
    return json({ currentVersion: row.latest_version, nextSerial: 0, fence: row.fence,
      compareBaseline: run.base_version !== null && run.base_version === row.latest_version });
  }
  if (match[2] === "baseline") {
    const row = await env.DB.prepare("SELECT w.id FROM managed_runs r JOIN workspaces w ON w.id = r.workspace_id WHERE " + active +
      " AND r.base_version IS NOT NULL AND r.base_version = w.latest_version")
      .bind(run.id, run.lease_hash, run.lease_nonce).first();
    if (!row) throw new HttpError(409, "Apply baseline changed");
    return callbacks.baseline(authorization, run);
  }
  if (match[2] === "unchanged") {
    const baseline = string(input.expectedVersion, /^sv-[a-f0-9-]{36}$/, "baseline");
    const digest = string(input.compactSHA256, /^[a-f0-9]{64}$/, "state digest");
    if (typeof input.fence !== "number" || !Number.isSafeInteger(input.fence) || input.fence < 0) throw new HttpError(422, "Invalid workspace fence");
    const receipt = await env.DB.prepare("INSERT INTO run_unchanged_receipts (run_id,lease_hash,lease_nonce,baseline_version,fence,compact_sha256,created_at)" +
      " SELECT r.id,r.lease_hash,r.lease_nonce,w.latest_version,w.fence,?,unixepoch() FROM managed_runs r JOIN workspaces w ON w.id = r.workspace_id" +
      " JOIN state_versions s ON s.id = w.latest_version AND s.committed_at IS NOT NULL AND s.deleted_at IS NULL" +
      " WHERE " + active + " AND r.base_version = w.latest_version AND w.latest_version = ? AND w.fence = ?" +
      " ON CONFLICT(run_id) DO UPDATE SET compact_sha256=excluded.compact_sha256" +
      " WHERE run_unchanged_receipts.lease_hash=excluded.lease_hash AND run_unchanged_receipts.lease_nonce=excluded.lease_nonce" +
      " AND run_unchanged_receipts.baseline_version=excluded.baseline_version AND run_unchanged_receipts.fence=excluded.fence" +
      " AND run_unchanged_receipts.compact_sha256=excluded.compact_sha256 RETURNING run_id")
      .bind(digest, run.id, run.lease_hash, run.lease_nonce, baseline, input.fence).first();
    if (!receipt) throw new HttpError(409, "Apply baseline or lease changed");
    return json({ unchanged: true });
  }
  const expectedVersion = input.expectedVersion === null ? null : string(input.expectedVersion, /^sv-[a-f0-9-]{36}$/, "baseline");
  if (typeof input.serial !== "number" || !Number.isSafeInteger(input.serial) || input.serial < 0) throw new HttpError(422, "Invalid state serial");
  const lineage = string(input.lineage, /^[a-zA-Z0-9._:-]{1,128}$/, "lineage");
  const md5 = string(input.md5, /^[a-f0-9]{32}$/, "state digest");
  const sha256 = string(input.inputSHA256, /^[a-f0-9]{64}$/, "input digest");
  // Only a state already committed by this exact lease is a safe retry.
  const same = await env.DB.prepare("SELECT s.id FROM managed_runs r JOIN workspaces w ON w.id = r.workspace_id" +
    " JOIN state_versions s ON s.id = w.latest_version AND s.deleted_at IS NULL AND s.committed_at IS NOT NULL" +
    " WHERE " + active + " AND s.actor = ? AND s.runner_lease_hash = r.lease_hash AND s.runner_lease_nonce = r.lease_nonce" +
    " AND s.serial = ? AND s.lineage = ? AND s.md5 = ? AND s.sha256 = ?")
    .bind(run.id, run.lease_hash, run.lease_nonce, actor, input.serial, lineage, md5, sha256).first();
  if (same) return json({ noop: true });
  const version = "sv-" + crypto.randomUUID();
  const created = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare("INSERT INTO state_versions (id,workspace_id,actor,fence,serial,lineage,md5,grant_expires,created_at,runner_lease_hash,runner_lease_nonce)" +
    " SELECT ?,w.id,?,w.fence,?,?,?,?,?,?,? FROM managed_runs r JOIN workspaces w ON w.id = r.workspace_id" +
    " LEFT JOIN state_versions previous ON previous.id = w.latest_version AND previous.deleted_at IS NULL" +
    " WHERE " + active + " AND w.latest_version IS ? AND r.base_version IS w.latest_version" +
    " AND (previous.id IS NULL OR (previous.serial < ? AND previous.lineage = ?)) RETURNING id")
    .bind(version, actor, input.serial, lineage, md5, created + 900, created, run.lease_hash, run.lease_nonce,
      run.id, run.lease_hash, run.lease_nonce, expectedVersion, input.serial, lineage).first();
  if (!row) throw new HttpError(409, "Apply lease or state changed");
  return json({ version, token: callbacks.uploadGrant(version, created + 900) });
}

// Private routes for the fixed-host gateway. The caller must dispatch these
// only when the transfer service is enabled and preserve its bearer boundary.
export async function operatorGatewayRoute(request: Request, env: GatewayEnv, callbacks: OperatorGatewayCallbacks): Promise<Response | null> {
  const match = /^\/internal\/state-gateway\/(workspaces\/(ws-[a-f0-9-]{36})|versions\/(sv-[a-f0-9-]{36}))\/(authorize|reserve|result|source)$/.exec(new URL(request.url).pathname);
  if (!match) return null;
  if (request.method !== "POST") throw new HttpError(405, "Method not allowed");
  requireBearer(request, env.TRANSFER_TOKEN);
  const input = await body(request, 4096);
  const authorization = string(input.authorization, /^Bearer [^\s]{1,249}$/, "authorization");
  const source = match[3] ?? null;
  if (source && !callbacks.sourceWorkspace) throw new HttpError(404, "Not found");
  const workspace = source ? await callbacks.sourceWorkspace!(source) : match[2];
  const identity = await callbacks.authenticate(authorization, workspace, Boolean(source));
  const action = match[4];
  if (action === "authorize") return json(await previewOperatorState(env, workspace, source));
  if (action === "source") {
    if (!source || !callbacks.source) throw new HttpError(404, "Not found");
    await previewOperatorState(env, workspace, source);
    return callbacks.source(authorization, workspace, source);
  }
  if (action === "result") {
    const version = string(input.version, /^sv-[a-f0-9-]{36}$/, "state version");
    return json(await callbacks.result(authorization, workspace, version));
  }
  const digest = string(input.inputSHA256, /^[a-f0-9]{64}$/, "input digest");
  if (source && digest !== createHash("sha256").update("rollback:" + source).digest("hex")) throw new HttpError(422, "Invalid rollback receipt digest");
  const receipt = await findOperatorReceipt(env, identity, workspace, digest);
  if (receipt) return json({ noop: true, version: receipt });
  const expectedVersion = input.expectedVersion === null ? null : string(input.expectedVersion, /^sv-[a-f0-9-]{36}$/, "baseline");
  if (typeof input.serial !== "number") throw new HttpError(422, "Invalid state serial");
  if (source && (typeof input.fence !== "number" || !Number.isSafeInteger(input.fence) || input.fence < 0)) throw new HttpError(422, "Invalid rollback fence");
  const version = await reserveOperatorState(env, identity, { workspace, expectedVersion, sourceVersion: source,
    serial: input.serial, lineage: string(input.lineage, /^[a-zA-Z0-9._:-]{1,128}$/, "lineage"),
    md5: string(input.md5, /^[a-f0-9]{32}$/, "state digest"), inputDigest: digest,
    expectedFence: source ? input.fence as number : undefined,
    reason: source ? "Rollback state version" : "Manual state upload", kind: source ? "rollback" : "manual" });
  const state = await env.DB.prepare("SELECT grant_expires FROM state_versions WHERE id = ?").bind(version).first<{ grant_expires: number }>();
  if (!state) throw new HttpError(503, "State reservation unavailable");
  return json({ version, token: callbacks.uploadGrant(version, state.grant_expires) });
}

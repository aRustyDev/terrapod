import { isVcsWorkspace, vcsEnabled, type VcsEnv } from "./vcs";
import { createHash, createHmac } from "node:crypto";
import { body, hash, HttpError, json, now, record, requireBearer, string } from "./http";
import { uploadRunLog } from "./run-logs";
import { plaintext } from "./envelope";
import { handoffToConfigure } from "./configure-handoff";

interface RunEnv extends VcsEnv {
  DB: D1Database;
  ARTIFACTS: R2Bucket;
  RUNNER_TOKEN: string;
  BROKER?: Fetcher;
  OPERATOR_STATE_GATEWAY_ENABLED?: string;
  TRANSFER_URL?: string;
  PRIMARY_PRIVATE_RUNNER?: string;
  CONFIGURE_ENABLED?: string;
}

export interface Run {
  id: string;
  workspace_id: string;
  actor: string;
  base_version: string | null;
  configuration_version_id: string | null;
  working_directory: string;
  plan_only: number;
  save_plan: number;
  has_changes: number | null;
  auto_apply: number;
  actor_token_hash: string | null;
  is_destroy: number;
  refresh_only: number;
  refresh: number;
  targets_json: string;
  replacements_json: string;
  secret_version: string | null;
  status: string;
  configure_id?: string | null;
  configure_status?: string | null;
  configure_effective?: number;
  plan_digest: string | null;
  lease_hash: string | null;
  lease_expires: number | null;
  runner_policy: "hosted" | "private" | "either";
  lease_owner: string | null;
  lease_nonce: string | null;
  job_name: string | null;
  job_namespace: string | null;
  created_at: number;
  updated_at: number;
}

const runPattern = /^run-[a-f0-9-]{36}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const maximumPlan = 16 * 1024 * 1024;
const leaseSeconds = 20 * 60;

export const configureJoin = " LEFT JOIN configure_runs c ON c.parent_run_id = r.id";
export const configureColumns = "c.id AS configure_id, c.status AS configure_status," +
  " (r.configuration_version_id IS NOT NULL AND r.plan_only=0 AND r.is_destroy=0 AND r.refresh_only=0" +
  " AND COALESCE(r.configure_after_apply, EXISTS (SELECT 1 FROM workspace_configure_handoffs h" +
  " WHERE h.workspace_id=r.workspace_id))) AS configure_effective";

export function managedRunStatus(run: Run): string {
  if (["queued", "running", "stopping"].includes(run.configure_status ?? "")) return "configuring";
  if (run.configure_status === "failed") return "failed";
  if (run.configure_status === "cancelled") return "cancelled";
  return run.status;
}

function vcsApplySource(run: string, workspace: string) {
  return "(NOT EXISTS (SELECT 1 FROM vcs_configurations vc WHERE vc.configuration_id=" + run + ".configuration_version_id)" +
    " AND NOT EXISTS (SELECT 1 FROM vcs_workspace_bindings b WHERE b.workspace_id=" + workspace + ".id)" +
    " OR EXISTS (SELECT 1 FROM vcs_configurations vc JOIN vcs_workspace_bindings b ON b.revision=vc.binding_revision" +
    " JOIN vcs_connections c ON c.id=b.connection_id AND c.status='active'" +
    " WHERE vc.configuration_id=" + run + ".configuration_version_id AND b.workspace_id=" + workspace + ".id))";
}

export function runResource(run: Run): Response {
  return json({ data: {
    type: "managed-runs", id: run.id,
    attributes: { status: managedRunStatus(run), "plan-digest": run.plan_digest, "base-state-version": run.base_version,
      "runner-policy": run.runner_policy, "runner-owner": run.lease_owner, "job-name": run.job_name,
      ...(run.configure_effective !== undefined ? { "configure-after-apply": Boolean(run.configure_effective),
        "run-kind": run.configure_effective || run.configure_id ? "full" : "plan_apply" } : {}) },
    relationships: { workspace: { data: { type: "workspaces", id: run.workspace_id } },
      ...(run.configure_id ? { configure: { data: { type: "configure-runs", id: run.configure_id } } } : {}) },
  } });
}

export async function runByID(env: RunEnv, id: string): Promise<Run> {
  const enabled = env.CONFIGURE_ENABLED === "true";
  const row = await env.DB.prepare("SELECT r.*" + (enabled ? ", " + configureColumns : "") +
    " FROM managed_runs r JOIN workspaces w ON w.id = r.workspace_id" + (enabled ? configureJoin : "") + " WHERE r.id = ? AND w.deleted_at IS NULL").bind(id).first<Run>();
  if (!row) throw new HttpError(404, "Managed run not found");
  return row;
}

export async function admitRun(request: Request, env: RunEnv, workspaceID: string, actor: string, tokenHash?: string): Promise<Response> {
  if (await isVcsWorkspace(env,workspaceID)) throw new HttpError(422,"Inline apply runs are unavailable on VCS workspaces");
  const input = await body(request);
  if (input["is-configure"] === true) throw new HttpError(422, "Use the native run API for configure runs");
  const config = string(input.configuration, /^[\s\S]{1,50000}$/, "configuration");
  const secret = input["apply-secret"] === undefined ? null :
    string(input["apply-secret"], /^sec-[a-f0-9-]{36}$/, "apply secret version");
  const policy = string(input["runner-policy"] ?? "hosted", /^(hosted|private|either)$/, "runner policy");
  const id = "run-" + crypto.randomUUID();
  await env.ARTIFACTS.put(id + "/main.tf", config, { onlyIf: { etagDoesNotMatch: "*" } });
  const run = await env.DB.prepare(
    "INSERT INTO managed_runs (id, workspace_id, actor, base_version, status, created_at, updated_at, secret_version, runner_policy)" +
    " SELECT ?, w.id, ?, w.latest_version, 'queued', ?, ?, ?, ? FROM workspaces w WHERE w.id = ? AND w.deleted_at IS NULL AND execution_mode = 'remote'" +
    " AND state_diverged = 0 AND lock_owner IS NULL" +
    " AND (? <> 'hosted' OR NOT EXISTS (SELECT 1 FROM workspace_pool_assignments p WHERE p.workspace_id = w.id))" +
    " AND (? NOT LIKE 'usr-%' OR EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id = g.principal_id" +
    " WHERE g.principal_id = ? AND g.workspace_id = w.id AND g.capability = 'run:plan' AND t.token_hash = ? AND t.revoked_at IS NULL AND t.expires_at > unixepoch()))" +
    " AND (? IS NULL OR EXISTS" +
    " (SELECT 1 FROM secret_versions s WHERE s.id = ? AND s.workspace_id = w.id)) RETURNING *",
  ).bind(id, actor, now(), now(), secret, policy, workspaceID, policy, actor, actor, tokenHash ?? null, secret, secret).first<Run>();
  if (!run) {
    await env.ARTIFACTS.delete(id + "/main.tf");
    throw new HttpError(409, "Workspace or apply secret cannot admit a managed run");
  }
  const response = runResource(run);
  return new Response(response.body, { status: 201, headers: response.headers });
}

/** The caller resolves the workspace and checks run:plan before admission. */
export async function admitConfiguredRun(request: Request, env: RunEnv, workspaceID: string, actor: string, tokenHash?: string, resolved?: string): Promise<Response> {
  const data = record((await body(request)).data);
  const attrs = record(data.attributes ?? {});
  if (attrs["is-configure"] !== undefined && attrs["is-configure"] !== false) {
    throw new HttpError(422, "Use the native run API for configure runs");
  }
  if ([attrs.playbook, attrs.limit].some(value => value !== undefined && value !== "")) {
    throw new HttpError(422, "Playbook and limit are only available for configure runs");
  }
  const relationships = record(data.relationships);
  const cv = resolved ? {id:resolved,type:"configuration-versions"} : record(record(relationships["configuration-version"]).data);
  const versionID = string(cv.id, /^cv-[a-f0-9-]{36}$/, "configuration version");
  if (cv.type !== "configuration-versions") throw new HttpError(422, "Invalid configuration version relationship");
  if (attrs["plan-only"] !== undefined && typeof attrs["plan-only"] !== "boolean") {
    throw new HttpError(422, "Invalid plan-only option");
  }
  if (attrs["save-plan"] !== undefined && typeof attrs["save-plan"] !== "boolean") {
    throw new HttpError(422, "Invalid save-plan option");
  }
  const savePlan = attrs["save-plan"] === true;
  if (savePlan && attrs["plan-only"] === true) throw new HttpError(422, "Saved plans cannot be plan-only");
  if (attrs["auto-apply"] !== undefined && typeof attrs["auto-apply"] !== "boolean") {
    throw new HttpError(422, "Invalid auto-apply option");
  }
  const autoApply = attrs["auto-apply"] === true;
  if (autoApply && (savePlan || attrs["plan-only"] === true)) throw new HttpError(422, "Auto apply cannot be combined with plan-only or saved plans");
  const unsupported = ["allow-empty-apply"];
  if (unsupported.some(key => attrs[key] !== undefined && attrs[key] !== false && attrs[key] !== null) ||
      ["is-destroy", "refresh-only", "refresh"].some(key => attrs[key] !== undefined && attrs[key] !== null && typeof attrs[key] !== "boolean") ||
      (attrs.variables !== undefined && (!Array.isArray(attrs.variables) || attrs.variables.length > 0))) {
    throw new HttpError(422, "Requested run options are not yet supported");
  }
  const addresses = (value: unknown): string[] => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.length > 100 || value.some(item => typeof item !== "string" || item.length < 1 || item.length > 1024)) {
      throw new HttpError(422, "Invalid target or replace addresses");
    }
    return value as string[];
  };
  const targets = addresses(attrs["target-addrs"]);
  const replacements = addresses(attrs["replace-addrs"]);
  const destroy = attrs["is-destroy"] === true;
  const refreshOnly = attrs["refresh-only"] === true;
  if (destroy && refreshOnly) throw new HttpError(422, "Destroy and refresh-only cannot be combined");
  const configureEnabled = env.CONFIGURE_ENABLED === "true";
  const configureOverride = attrs["configure-after-apply"];
  if (configureOverride !== undefined && typeof configureOverride !== "boolean") {
    throw new HttpError(422, "Invalid configure-after-apply option");
  }
  if (configureOverride === true) {
    if (!configureEnabled || destroy || refreshOnly || attrs["plan-only"] === true) {
      throw new HttpError(422, "Configure after apply requires an eligible apply");
    }
    const settings = await env.DB.prepare("SELECT h.workspace_id, cv.speculative FROM workspace_configure_handoffs h" +
      " LEFT JOIN configuration_versions cv ON cv.id=? AND cv.workspace_id=h.workspace_id WHERE h.workspace_id=?")
      .bind(versionID, workspaceID).first<{ speculative: number | null }>();
    if (!settings || settings.speculative === 1) throw new HttpError(422, "Configure after apply requires workspace settings and a non-speculative configuration");
  }
  const configureOption = configureOverride === undefined ? null : Number(configureOverride);
  const linked = await isVcsWorkspace(env,workspaceID);
  const id = "run-" + crypto.randomUUID();
  const run = await env.DB.prepare(
    "INSERT INTO managed_runs (id, workspace_id, actor, base_version, status, created_at, updated_at," +
    " runner_policy, configuration_version_id, working_directory, plan_only, save_plan, auto_apply, actor_token_hash, is_destroy, refresh_only, refresh, targets_json, replacements_json" + (configureEnabled ? ", configure_after_apply" : "") + ")" +
    " SELECT ?, w.id, ?, w.latest_version, 'queued', ?, ?, 'either', cv.id, w.working_directory, (cv.speculative = 1 OR ? = 1), ?, ?, ?, ?, ?, ?, ?, ?" + (configureEnabled ? ", ?" : "") +
    " FROM workspaces w JOIN configuration_versions cv ON cv.workspace_id = w.id AND cv.id = ?" +
    " WHERE w.id = ? AND w.deleted_at IS NULL AND w.execution_mode = 'remote' AND w.state_diverged = 0 AND (? = 1 OR w.lock_owner IS NULL)" +
    (linked ? resolved ?
      " AND EXISTS (SELECT 1 FROM vcs_configurations vc JOIN vcs_workspace_bindings b ON b.workspace_id=w.id" +
      " WHERE vc.configuration_id=cv.id AND vc.binding_revision=b.revision)" :
      " AND (cv.speculative=1 OR ?=1)" : "") +
    " AND (? = 0 OR cv.speculative = 0)" +
    " AND (? = 0 OR cv.speculative = 0)" +
    (configureEnabled ? " AND (? IS NOT 1 OR (cv.speculative=0 AND EXISTS (SELECT 1 FROM workspace_configure_handoffs h WHERE h.workspace_id=w.id)))" : "") +
    " AND (? NOT LIKE 'usr-%' OR EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id = g.principal_id WHERE g.principal_id = ?" +
    " AND g.workspace_id = w.id AND g.capability = 'run:plan' AND t.token_hash = ? AND t.revoked_at IS NULL AND t.expires_at > unixepoch()))" +
    " AND (? = 0 OR ? NOT LIKE 'usr-%' OR EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id = g.principal_id" +
    " WHERE g.principal_id = ? AND g.workspace_id = w.id AND g.capability = 'run:apply'" +
    " AND t.token_hash = ? AND t.revoked_at IS NULL AND t.expires_at > unixepoch()))" +
    " AND (? = 0 OR ? NOT LIKE 'usr-%' OR EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id = g.principal_id" +
    " WHERE g.principal_id = ? AND g.workspace_id = w.id AND g.capability = 'run:apply-destroy'" +
    " AND t.token_hash = ? AND t.revoked_at IS NULL AND t.expires_at > unixepoch()))" +
    " AND (cv.status = 'uploaded' OR (cv.status = 'pending' AND cv.grant_expires > unixepoch()))" +
    " AND (w.latest_version IS NULL OR EXISTS (SELECT 1 FROM state_versions sv WHERE sv.id = w.latest_version" +
    " AND sv.committed_at IS NOT NULL AND sv.deleted_at IS NULL)) RETURNING *",
  ).bind(id, actor, now(), now(), Number(attrs["plan-only"] === true), Number(savePlan), Number(autoApply), tokenHash ?? null, Number(destroy), Number(refreshOnly),
    Number(attrs.refresh !== false), JSON.stringify(targets), JSON.stringify(replacements), ...(configureEnabled ? [configureOption] : []), versionID, workspaceID,
    Number(savePlan), ...(linked && !resolved ? [Number(attrs["plan-only"] === true)] : []),
    Number(savePlan), Number(autoApply), ...(configureEnabled ? [configureOption] : []), actor, actor, tokenHash ?? null,
    Number(autoApply), actor, actor, tokenHash ?? null, Number(destroy), actor, actor, tokenHash ?? null).first<Run>();
  if (!run) throw new HttpError(409, "Workspace or configuration version cannot admit a run");
  const response = runResource(run);
  return new Response(response.body, { status: 201, headers: response.headers });
}

export async function changeRun(request: Request, env: RunEnv, run: Run, action: string, actor: string, tokenHash?: string): Promise<Response> {
  let updated: Run | null;
  if (action === "apply") {
    const digest = string((await body(request))["plan-digest"], digestPattern, "approved plan digest");
    updated = await env.DB.prepare(
      "UPDATE managed_runs SET status = 'apply_queued', lease_hash = NULL, lease_expires = NULL, lease_owner = NULL, lease_nonce = NULL," +
      " job_name = NULL, job_namespace = NULL, approver_id = ?, approver_token_hash = ?, updated_at = ?" +
      " WHERE id = ? AND status = 'planned' AND plan_digest = ? AND plan_only = 0" +
      " AND (has_changes IS NULL OR has_changes <> 0 OR configuration_version_id IS NULL)" +
      " AND (? NOT LIKE 'usr-%' OR EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id = g.principal_id WHERE g.principal_id = ?" +
      " AND g.workspace_id = managed_runs.workspace_id AND g.capability = 'run:apply' AND t.token_hash = ? AND t.revoked_at IS NULL AND t.expires_at > unixepoch()))" +
      " AND (is_destroy = 0 OR ? NOT LIKE 'usr-%' OR EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id = g.principal_id" +
      " WHERE g.principal_id = ? AND g.workspace_id = managed_runs.workspace_id AND g.capability = 'run:apply-destroy'" +
      " AND t.token_hash = ? AND t.revoked_at IS NULL AND t.expires_at > unixepoch())) AND EXISTS (" +
      " SELECT 1 FROM workspaces w WHERE w.id = managed_runs.workspace_id" +
      " AND w.deleted_at IS NULL AND w.latest_version IS managed_runs.base_version AND w.state_diverged = 0" +
      (vcsEnabled(env) ? " AND " + vcsApplySource("managed_runs","w") : "") +
      " AND ((managed_runs.save_plan = 1 AND w.lock_owner IS NULL) OR" +
      " (managed_runs.save_plan = 0 AND w.lock_owner = 'run:' || managed_runs.id))) RETURNING *",
    ).bind(actor, tokenHash ?? null, now(), run.id, digest, actor, actor, tokenHash ?? null, actor, actor, tokenHash ?? null).first<Run>();
  } else if (action === "cancel") {
    updated = await env.DB.prepare(
      "UPDATE managed_runs SET status = CASE WHEN status = 'applying' THEN 'state_diverged' ELSE 'cancelled' END," +
      " updated_at = ? WHERE id = ? AND status IN ('queued', 'planning', 'planned', 'apply_queued', 'applying')" +
      " AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id = managed_runs.workspace_id AND w.deleted_at IS NULL)" +
      " AND (? NOT LIKE 'usr-%' OR EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id = g.principal_id WHERE g.principal_id = ?" +
      " AND g.workspace_id = managed_runs.workspace_id AND g.capability = 'run:cancel' AND t.token_hash = ? AND t.revoked_at IS NULL AND t.expires_at > unixepoch())) RETURNING *",
    ).bind(now(), run.id, actor, actor, tokenHash ?? null).first<Run>();
  } else {
    throw new HttpError(404, "Not found");
  }
  if (!updated) throw new HttpError(409, "Managed run status or approved plan changed");
  return runResource(updated);
}

export async function expireRuns(env: RunEnv): Promise<void> {
  await env.DB.prepare(
    "UPDATE managed_runs SET status = CASE WHEN status = 'applying' THEN 'state_diverged' ELSE 'failed' END," +
    " updated_at = ? WHERE id IN (SELECT id FROM managed_runs WHERE status IN ('planning', 'applying')" +
    " AND lease_expires <= ? ORDER BY lease_expires LIMIT 50)",
  ).bind(now(), now()).run();
}

/** Reconcile automatic approvals after plan commit or a controller restart. */
export async function autoConfirmRuns(env: RunEnv, runID: string | null = null): Promise<void> {
  await env.DB.prepare(
    "UPDATE managed_runs SET status = 'apply_queued', lease_hash = NULL, lease_expires = NULL," +
    " lease_owner = NULL, lease_nonce = NULL, job_name = NULL, job_namespace = NULL," +
    " approver_id = actor, approver_token_hash = actor_token_hash, updated_at = ?" +
    " WHERE id IN (SELECT r.id FROM managed_runs r JOIN workspaces w ON w.id = r.workspace_id" +
    " WHERE r.status = 'planned' AND r.auto_apply = 1 AND r.plan_only = 0 AND r.save_plan = 0" +
    " AND r.plan_digest IS NOT NULL AND r.has_changes = 1 AND w.lock_owner = 'run:' || r.id" +
    " AND w.deleted_at IS NULL AND w.state_diverged = 0 AND w.latest_version IS r.base_version" +
    (vcsEnabled(env) ? " AND " + vcsApplySource("r","w") : "") +
    " AND (r.actor NOT LIKE 'usr-%' OR EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t" +
    " ON t.principal_id = g.principal_id WHERE g.principal_id = r.actor AND g.workspace_id = r.workspace_id" +
    " AND g.capability = 'run:apply' AND t.token_hash = r.actor_token_hash AND t.revoked_at IS NULL AND t.expires_at > unixepoch()))" +
    " AND (r.is_destroy = 0 OR r.actor NOT LIKE 'usr-%' OR EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t" +
    " ON t.principal_id = g.principal_id WHERE g.principal_id = r.actor AND g.workspace_id = r.workspace_id" +
    " AND g.capability = 'run:apply-destroy' AND t.token_hash = r.actor_token_hash AND t.revoked_at IS NULL AND t.expires_at > unixepoch()))" +
    " AND (? IS NULL OR r.id = ?) ORDER BY r.created_at LIMIT 50)",
  ).bind(now(), runID, runID).run();
}

export async function claimRun(request: Request, env: RunEnv): Promise<Response> {
  requireBearer(request, env.RUNNER_TOKEN);
  const assignedRun = request.headers.get("x-terrapod-run");
  const phase = request.headers.get("x-terrapod-phase");
  if ((assignedRun !== null || phase !== null) &&
      (!assignedRun || !runPattern.test(assignedRun) || (phase !== "plan" && phase !== "apply"))) {
    throw new HttpError(422, "Invalid runner assignment");
  }
  const queuedState = phase === "plan" ? "queued" : phase === "apply" ? "apply_queued" : null;
  const claim = await claimAttempt(env, "hosted", assignedRun, queuedState);
  if (!claim) return new Response(null, { status: 204 });
  return Response.json(assignment(claim.run, claim.token, env));
}

export function privateToken(env: RunEnv, nonce: string): string {
  return "runlease." + createHmac("sha384", env.RUNNER_TOKEN)
    .update("terrapod.private-attempt:" + nonce).digest("hex").slice(0, 72);
}

export function assignment(run: Run, token: string, env?: RunEnv) {
  return { id: run.id, workspace: run.workspace_id, phase: run.status === "planning" ? "plan" : "apply",
    token, planDigest: run.plan_digest, hasState: run.base_version !== null, workingDirectory: run.working_directory,
    isDestroy: run.is_destroy === 1, refreshOnly: run.refresh_only === 1, refresh: run.refresh !== 0,
    targets: JSON.parse(run.targets_json), replacements: JSON.parse(run.replacements_json),
    stateGateway: env?.OPERATOR_STATE_GATEWAY_ENABLED === "true" ? env.TRANSFER_URL : undefined };
}

export async function claimAttempt(env: RunEnv, owner: string, assignedRun: string | null = null,
  queuedState: string | null = null, listenerFingerprint: string | null = null): Promise<{ run: Run; token: string } | null> {
  await expireRuns(env);
  const pool = owner === "hosted" ? "hosted" : "private";
  const nonce = crypto.randomUUID();
  const token = pool === "hosted" ? "runlease." + nonce + crypto.randomUUID() : privateToken(env, nonce);
  const run = await env.DB.prepare(
    "UPDATE managed_runs SET status = CASE WHEN status = 'queued' THEN 'planning' ELSE 'applying' END," +
    " lease_hash = ?, lease_expires = ?, lease_owner = ?, lease_nonce = ?, updated_at = ? WHERE id = (" +
    " SELECT r.id FROM managed_runs r JOIN workspaces w ON w.id = r.workspace_id" +
    " WHERE r.status IN ('queued', 'apply_queued') AND" +
    " ((r.save_plan = 1 AND r.status = 'queued') OR w.lock_owner = 'run:' || r.id)" +
    " AND w.deleted_at IS NULL AND w.state_diverged = 0 AND w.latest_version IS r.base_version AND r.runner_policy IN (?, 'either')" +
    " AND (? = 'hosted' OR EXISTS (SELECT 1 FROM private_listeners active WHERE active.id = ? AND active.revoked = 0" +
    " AND (? IS NULL OR (active.fingerprint = ? AND active.expires_at > unixepoch()) OR EXISTS" +
    " (SELECT 1 FROM listener_certificates c WHERE c.listener_id = active.id AND c.fingerprint = ? AND c.expires_at > unixepoch()))))" +
    " AND (NOT EXISTS (SELECT 1 FROM run_pool_assignments rp WHERE rp.run_id = r.id) OR" +
    " (? <> 'hosted' AND EXISTS (SELECT 1 FROM run_pool_assignments rp JOIN listener_names ln ON ln.pool_id = rp.pool_id" +
    " JOIN private_listeners l ON l.id = ln.listener_id WHERE rp.run_id = r.id AND ln.listener_id = ? AND l.revoked = 0)))" +
    (env.PRIMARY_PRIVATE_RUNNER === "true" ? " AND (? = 'hosted' OR EXISTS (SELECT 1 FROM run_pool_assignments rp" +
      " JOIN listener_names ln ON ln.pool_id = rp.pool_id JOIN workspace_private_runner_opt_ins o" +
      " ON o.workspace_id = r.workspace_id AND o.pool_id = rp.pool_id JOIN workspace_pool_assignments wp" +
      " ON wp.workspace_id = r.workspace_id AND wp.pool_id = rp.pool_id WHERE rp.run_id = r.id AND ln.listener_id = ?))" : "") +
    " AND (r.configuration_version_id IS NULL OR EXISTS (SELECT 1 FROM configuration_versions cv" +
    " WHERE cv.id = r.configuration_version_id AND cv.workspace_id = r.workspace_id AND cv.status = 'uploaded'))" +
    (vcsEnabled(env) ? " AND (r.status <> 'apply_queued' OR " + vcsApplySource("r","w") + ")" : "") +
    " AND (r.status <> 'apply_queued' OR COALESCE(r.approver_id, r.actor) NOT LIKE 'usr-%' OR EXISTS (" +
    " SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id = g.principal_id" +
    " WHERE g.principal_id = COALESCE(r.approver_id, r.actor) AND g.workspace_id = r.workspace_id AND g.capability = 'run:apply'" +
    " AND t.token_hash = r.approver_token_hash AND t.revoked_at IS NULL AND t.expires_at > unixepoch()))" +
    " AND (r.status <> 'apply_queued' OR r.is_destroy = 0 OR COALESCE(r.approver_id, r.actor) NOT LIKE 'usr-%' OR EXISTS (" +
    " SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id = g.principal_id" +
    " WHERE g.principal_id = COALESCE(r.approver_id, r.actor) AND g.workspace_id = r.workspace_id AND g.capability = 'run:apply-destroy'" +
    " AND t.token_hash = r.approver_token_hash AND t.revoked_at IS NULL AND t.expires_at > unixepoch()))" +
    " AND (? IS NULL OR r.id = ?) AND (? IS NULL OR r.status = ?)" +
    " ORDER BY r.created_at, r.id LIMIT 1) RETURNING *",
  ).bind(hash(token).toString("hex"), now() + leaseSeconds, owner, nonce, now(), pool, owner, owner, listenerFingerprint, listenerFingerprint, listenerFingerprint, owner, owner,
    ...(env.PRIMARY_PRIVATE_RUNNER === "true" ? [owner, owner] : []),
    assignedRun, assignedRun, queuedState, queuedState).first<Run>();
  console.log(JSON.stringify({ event: "runner.claim", owner, assignment: assignedRun, run: run?.id ?? null,
    phase: run ? assignment(run, token).phase : null }));
  return run ? { run, token } : null;
}

export async function runLease(request: Request, env: RunEnv, id?: string): Promise<Run> {
  const header = request.headers.get("authorization") ?? "";
  if (!/^Bearer runlease\.[a-f0-9-]{72}$/.test(header)) throw new HttpError(401, "Runner lease required");
  if (id && !runPattern.test(id)) throw new HttpError(404, "Not found");
  const run = await env.DB.prepare("SELECT r.* FROM managed_runs r JOIN workspaces w ON w.id = r.workspace_id" +
    " WHERE r.lease_hash = ? AND (? IS NULL OR r.id = ?) AND w.deleted_at IS NULL")
    .bind(hash(header.slice(7)).toString("hex"), id ?? null, id ?? null).first<Run>();
  if (!run || run.lease_expires === null || run.lease_expires <= now()) throw new HttpError(401, "Runner lease expired");
  return run;
}

export async function readPlan(env: RunEnv, run: Run): Promise<Response> {
  if (run.status !== "applying" || !run.plan_digest) throw new HttpError(409, "An approved apply lease is required");
  const plan = await env.ARTIFACTS.get(run.id + "/plans/" + run.plan_digest);
  if (!plan) throw new HttpError(503, "Approved plan is unavailable");
  return new Response(plan.body, { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } });
}

export async function runnerArtifact(request: Request, env: RunEnv, run: Run, kind: string): Promise<Response> {
  if (kind === "log") return uploadRunLog(request, env, run);
  if (kind === "config" && request.method === "GET" && ["planning", "applying"].includes(run.status)) {
    let key = run.id + "/main.tf";
    let encryption: { transfer: string; wrapped: string; size: number } | undefined;
    if (run.configuration_version_id) {
      const version = await env.DB.prepare("SELECT cv.object_key, cv.size, cv.encryption_transfer_id, t.wrapped_key" +
        " FROM configuration_versions cv LEFT JOIN configuration_transfers t ON t.id = cv.encryption_transfer_id" +
        " AND t.configuration_id = cv.id WHERE cv.id = ? AND cv.workspace_id = ? AND cv.status = 'uploaded'")
        .bind(run.configuration_version_id, run.workspace_id)
        .first<{ object_key: string | null; size: number | null; encryption_transfer_id: string | null; wrapped_key: string | null }>();
      if (!version?.object_key) throw new HttpError(503, "Run configuration version is unavailable");
      key = version.object_key;
      if (version.encryption_transfer_id) {
        if (!version.wrapped_key || !version.size) throw new HttpError(503, "Configuration encryption metadata is unavailable");
        encryption = { transfer: version.encryption_transfer_id, wrapped: version.wrapped_key, size: version.size };
      }
    }
    const config = await env.ARTIFACTS.get(key);
    if (!config) throw new HttpError(503, "Run configuration is unavailable");
    let stream = config.body;
    if (encryption) {
      if (!env.BROKER) throw new HttpError(503, "Configuration key broker is unavailable");
      const response = await env.BROKER.fetch("https://broker/unwrap", { method: "POST",
        body: JSON.stringify({ context: encryption.transfer, wrapped: encryption.wrapped }) });
      if (!response.ok) throw new HttpError(503, "Configuration key broker is unavailable");
      const result = await response.json<{ key: string }>();
      if (typeof result.key !== "string" || Buffer.from(result.key, "base64url").length !== 32) {
        throw new HttpError(503, "Configuration key broker returned an invalid key");
      }
      stream = plaintext(config.body, result.key, encryption.size);
    }
    return new Response(stream, { headers: { "content-type": run.configuration_version_id ? "application/gzip" : "text/plain", "cache-control": "no-store" } });
  }
  if (kind === "plan" && request.method === "GET") return readPlan(env, run);
  if (kind === "plan" && request.method === "PUT") {
    const changesHeader = request.headers.get("x-terrapod-plan-has-changes");
    if (changesHeader !== null && changesHeader !== "0" && changesHeader !== "1") {
      throw new HttpError(422, "Invalid plan change result");
    }
    const hasChanges = changesHeader === "0" ? 0 : 1;
    const length = Number(request.headers.get("content-length"));
    if (!request.body || !Number.isSafeInteger(length) || length < 1 || length > maximumPlan) {
      throw new HttpError(413, "Invalid plan artifact size");
    }
    if (run.status !== "planning" && run.status !== "planned" &&
        !(run.status === "applied" && (run.plan_only === 1 || run.has_changes === 0))) {
      throw new HttpError(409, "An active plan lease is required");
    }
    const bytes = await request.arrayBuffer();
    if (bytes.byteLength !== length) throw new HttpError(422, "Plan length differs from its declaration");
    const digest = createHash("sha256").update(new Uint8Array(bytes)).digest("hex");
    if (run.status === "planned" || run.status === "applied") {
      if (run.plan_digest !== digest || (run.has_changes !== null && run.has_changes !== hasChanges)) {
        throw new HttpError(409, "The stored plan differs");
      }
      return Response.json({ digest });
    }
    await env.ARTIFACTS.put(run.id + "/plans/" + digest, bytes, { onlyIf: { etagDoesNotMatch: "*" } });
    const updated = await env.DB.prepare(
      "UPDATE managed_runs SET status = CASE WHEN plan_only = 1 OR (configuration_version_id IS NOT NULL AND ? = 0)" +
      " THEN 'applied' ELSE 'planned' END, plan_digest = ?, has_changes = ?, updated_at = ?" +
      " WHERE id = ? AND status = 'planning' AND lease_hash = ? AND lease_expires > ?" +
      " AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id = managed_runs.workspace_id" +
      " AND w.deleted_at IS NULL AND w.latest_version IS managed_runs.base_version AND w.state_diverged = 0) RETURNING id",
    ).bind(hasChanges, digest, hasChanges, now(), run.id, run.lease_hash, now()).first();
    if (!updated) {
      const current = await runByID(env, run.id);
      if (!["planned", "applied"].includes(current.status) || current.plan_digest !== digest || current.has_changes !== hasChanges) {
        throw new HttpError(409, "Plan lease moved");
      }
    }
    await autoConfirmRuns(env, run.id);
    return Response.json({ digest });
  }
  if (kind === "complete" && request.method === "POST") {
    const input = await body(request);
    const outcome = string(input.outcome, /^(success|failure|unchanged)$/, "run outcome");
    const baselineDigest = outcome === "unchanged" ? string(input["state-sha256"], digestPattern, "unchanged state digest") : null;
    if (env.CONFIGURE_ENABLED === "true" && await handoffToConfigure(env, run, outcome, baselineDigest)) {
      // Completion acknowledges the runner's apply phase. Operator views
      // load the child phase to display the composite result.
      return runResource({ ...run, status: "applied" });
    }
    const complete = await env.DB.prepare(
      "UPDATE managed_runs AS r SET status = CASE WHEN r.status = 'planning' THEN 'failed'" +
      " WHEN ? = 'success' AND EXISTS (SELECT 1 FROM workspaces w JOIN state_versions sv ON w.latest_version = sv.id" +
      " WHERE w.id = r.workspace_id AND sv.actor = 'run:' || r.id AND sv.committed_at IS NOT NULL" +
      " AND sv.runner_lease_hash = r.lease_hash AND sv.runner_lease_nonce = r.lease_nonce)" +
      " THEN 'applied' WHEN ? = 'unchanged' AND EXISTS (" +
      " SELECT 1 FROM workspaces w JOIN state_versions sv ON sv.id = w.latest_version" +
      " WHERE w.id = r.workspace_id AND w.lock_owner = 'run:' || r.id AND sv.id = r.base_version" +
      " AND sv.sha256 = ? AND sv.committed_at IS NOT NULL AND EXISTS (SELECT 1 FROM run_unchanged_receipts proof" +
      " WHERE proof.run_id = r.id AND proof.lease_hash = r.lease_hash AND proof.lease_nonce = r.lease_nonce" +
      " AND proof.baseline_version = sv.id AND proof.fence = w.fence))" +
      " THEN 'applied' ELSE 'state_diverged' END, updated_at = ?" +
      " WHERE id = ? AND lease_hash = ? AND lease_expires > ?" +
      " AND (status = 'applying' OR (status = 'planning' AND ? = 'failure')) RETURNING *",
    ).bind(outcome, outcome, baselineDigest, now(), run.id, run.lease_hash, now(), outcome).first<Run>();
    if (complete) return runResource(complete);
    if ((run.status === "applied" && outcome !== "failure") || (run.status === "failed" && outcome === "failure")) {
      return runResource(run);
    }
    throw new HttpError(409, "Run lease moved");
  }
  throw new HttpError(404, "Not found");
}

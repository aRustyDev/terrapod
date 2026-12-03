/** Scheduled drift checks use normal configured plan-only runs and never commit state. */
export interface DriftEnv { DB: D1Database }
export type DriftSource = { id: string; commit: string | null; branch: string | null };
export type DriftResolver = (env: DriftEnv, workspaceID: string) => Promise<DriftSource | null>;

export async function driftAttributes(env: DriftEnv, workspaceID: string): Promise<Record<string, unknown>> {
  const row = await env.DB.prepare("SELECT * FROM workspace_drift WHERE workspace_id = ?").bind(workspaceID).first<{
    enabled: number; interval_seconds: number; status: string | null; latest_run_id: string | null; checked_at: number | null;
  }>();
  return { "drift-detection-enabled": row?.enabled === 1, "drift-detection-interval-seconds": row?.interval_seconds ?? 86400,
    "drift-status": row?.status ?? "", "drift-latest-run-id": row?.latest_run_id ?? null,
    "drift-last-checked-at": row?.checked_at ? new Date(row.checked_at * 1000).toISOString() : null };
}

export async function setDriftSettings(env: DriftEnv, workspaceID: string, enabled: boolean, intervalSeconds: number): Promise<void> {
  if (!Number.isSafeInteger(intervalSeconds) || intervalSeconds < 300 || intervalSeconds > 31536000) throw new Error("Invalid drift interval");
  await env.DB.prepare("INSERT INTO workspace_drift (workspace_id, enabled, interval_seconds, next_check_at) VALUES (?, ?, ?, unixepoch())" +
    " ON CONFLICT(workspace_id) DO UPDATE SET enabled = excluded.enabled, interval_seconds = excluded.interval_seconds," +
    " next_check_at = CASE WHEN excluded.enabled = 1 AND workspace_drift.enabled = 0 THEN unixepoch() ELSE workspace_drift.next_check_at END")
    .bind(workspaceID, Number(enabled), intervalSeconds).run();
}

/** Claims each due workspace before resolving its source, so overlapping cron invocations cannot create duplicate runs. */
export async function scheduleDrift(env: DriftEnv, resolve: DriftResolver): Promise<void> {
  const due = await env.DB.prepare("SELECT workspace_id FROM workspace_drift WHERE enabled = 1 AND next_check_at <= unixepoch()" +
    " AND (claim_expires IS NULL OR claim_expires <= unixepoch()) ORDER BY next_check_at, workspace_id LIMIT 100").all<{workspace_id: string}>();
  for (const {workspace_id: workspaceID} of due.results) {
    const token = crypto.randomUUID();
    const claimed = await env.DB.prepare("UPDATE workspace_drift SET claim_token = ?, claim_expires = unixepoch() + 300" +
      " WHERE workspace_id = ? AND enabled = 1 AND next_check_at <= unixepoch() AND (claim_expires IS NULL OR claim_expires <= unixepoch()) RETURNING workspace_id")
      .bind(token, workspaceID).first();
    if (!claimed) continue;
    let retry = true;
    try {
      const workspace = await env.DB.prepare("SELECT latest_version, lock_owner, state_diverged, execution_mode FROM workspaces WHERE id = ? AND deleted_at IS NULL")
        .bind(workspaceID).first<{latest_version: string | null; lock_owner: string | null; state_diverged: number; execution_mode: string}>();
      if (!workspace || !workspace.latest_version || workspace.execution_mode !== "remote") {
        retry = false;
        continue;
      }
      if (workspace.lock_owner || workspace.state_diverged) continue;
      const source = await resolve(env, workspaceID);
      const fallback = source ? null : await env.DB.prepare("SELECT cv.id FROM managed_runs r JOIN configuration_versions cv ON cv.id = r.configuration_version_id" +
        " WHERE r.workspace_id = ? AND r.status = 'applied' AND r.plan_only = 0 AND r.has_changes = 1 AND cv.status = 'uploaded'" +
        " ORDER BY r.updated_at DESC, r.id DESC LIMIT 1").bind(workspaceID).first<{id: string}>();
      const version = source?.id ?? fallback?.id;
      if (!version) continue;
      const runID = "run-" + crypto.randomUUID();
      // The INSERT guard rechecks lock and state after potentially slow source resolution.
      const insert = env.DB.prepare("INSERT INTO managed_runs (id, workspace_id, actor, base_version, status, created_at, updated_at, runner_policy, configuration_version_id, working_directory, plan_only)" +
        " SELECT ?, w.id, 'system:drift', w.latest_version, 'queued', unixepoch(), unixepoch(), 'either', cv.id, w.working_directory, 1" +
        " FROM workspaces w JOIN configuration_versions cv ON cv.id = ? AND cv.workspace_id = w.id AND cv.status = 'uploaded'" +
        " JOIN state_versions sv ON sv.id = w.latest_version AND sv.committed_at IS NOT NULL AND sv.deleted_at IS NULL" +
        " JOIN workspace_drift d ON d.workspace_id = w.id AND d.claim_token = ? AND d.claim_expires > unixepoch() AND d.enabled = 1" +
        " WHERE w.id = ? AND w.deleted_at IS NULL AND w.execution_mode = 'remote' AND w.state_diverged = 0 AND w.lock_owner IS NULL")
        .bind(runID, version, token, workspaceID);
      const link = env.DB.prepare("INSERT INTO drift_runs (run_id, workspace_id, commit_sha, branch) SELECT id, workspace_id, ?, ? FROM managed_runs WHERE id = ?")
        .bind(source?.commit ?? null, source?.branch ?? null, runID);
      const [admitted] = await env.DB.batch([insert, link]);
      retry = admitted.meta.changes === 0;
    } catch {
      // Source failures are isolated per workspace and preserve the prior result.
    } finally {
      await env.DB.prepare("UPDATE workspace_drift SET claim_token = NULL, claim_expires = NULL," +
        " next_check_at = unixepoch() + CASE WHEN ? THEN 60 ELSE interval_seconds END" +
        " WHERE workspace_id = ? AND claim_token = ?").bind(Number(retry), workspaceID, token).run();
    }
  }
}

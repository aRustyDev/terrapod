import { configurationArchiveDigest } from "./configure-archive";
import { configureOperatorSpec, latestInventoryBaseline, staticConfigureSpec } from "./configure-inventory-snapshot";
import { HttpError } from "./http";
import type { Run } from "./runs";

interface ConfigureHandoffEnv { DB: D1Database; ARTIFACTS: R2Bucket }

const eligibleConfigureHandoff =
  " FROM managed_runs r JOIN workspaces w ON w.id=r.workspace_id" +
  " JOIN workspace_configure_handoffs c ON c.workspace_id=w.id" +
  " JOIN configuration_versions cv ON cv.id=r.configuration_version_id AND cv.workspace_id=w.id" +
  " JOIN state_versions sv ON sv.id=w.latest_version AND sv.workspace_id=w.id" +
  " WHERE r.id=? AND r.status='applying' AND r.lease_hash=? AND r.lease_nonce=? AND r.lease_expires>unixepoch()" +
  " AND r.plan_only=0 AND r.is_destroy=0 AND r.refresh_only=0 AND r.has_changes=1 AND r.configure_after_apply IS NOT 0" +
  " AND w.deleted_at IS NULL AND w.state_diverged=0 AND w.lock_owner='run:' || r.id" +
  " AND cv.status='uploaded' AND cv.object_key IS NOT NULL AND cv.size>0" +
  " AND sv.committed_at IS NOT NULL AND sv.deleted_at IS NULL AND (" +
  " (?='success' AND sv.actor='run:' || r.id AND sv.fence=w.fence AND sv.runner_lease_hash=r.lease_hash AND sv.runner_lease_nonce=r.lease_nonce)" +
  " OR (?='unchanged' AND sv.sha256=? AND sv.id=r.base_version AND EXISTS (SELECT 1 FROM run_unchanged_receipts p WHERE p.run_id=r.id" +
  " AND p.baseline_version=sv.id AND p.fence=w.fence AND p.lease_hash=r.lease_hash AND p.lease_nonce=r.lease_nonce)))";

// Pin the original archive and declaration in the statement that transfers
// the workspace lock and retires the apply lease.
export async function handoffToConfigure(env: ConfigureHandoffEnv, run: Run, outcome: string,
  baselineDigest: string | null): Promise<boolean> {
  if (run.status !== "applying" || outcome === "failure") return false;
  const guards = [run.id, run.lease_hash, run.lease_nonce, outcome, outcome, baselineDigest];
  const candidate = await env.DB.prepare("SELECT cv.object_key,cv.encryption_transfer_id,c.spec," +
    " (json_array_length(r.targets_json)=0 AND json_array_length(r.replacements_json)=0) AS default_targeting" + eligibleConfigureHandoff)
    .bind(...guards).first<{ object_key: string; encryption_transfer_id: string | null; spec: string; default_targeting: number }>();
  if (!candidate) return false;
  const previousSpec = JSON.parse(candidate.spec);
  const spec = configureOperatorSpec(previousSpec);
  if (candidate.default_targeting && spec.configureAllHosts !== true && staticConfigureSpec(previousSpec)) {
    const snapshot = await latestInventoryBaseline(env.DB, run.workspace_id, spec);
    if (snapshot) spec.derivedBaseline = snapshot;
  }
  spec.archiveSha256 = await configurationArchiveDigest(env, candidate.object_key, candidate.encryption_transfer_id);
  const queued = await env.DB.prepare(
    "INSERT INTO configure_runs (id,workspace_id,actor,pool,archive_key,spec,deadline_seconds,status,created_at," +
    " parent_run_id,archive_configuration_id,archive_transfer_id,archive_plain_size)" +
    " SELECT ?,r.workspace_id,r.actor,c.pool,cv.object_key,?,c.deadline_seconds,'queued',unixepoch()," +
    " r.id,cv.id,cv.encryption_transfer_id,cv.size" + eligibleConfigureHandoff +
    " AND cv.object_key=? RETURNING id",
  ).bind("cfg-" + crypto.randomUUID(), JSON.stringify(spec), ...guards, candidate.object_key).first();
  if (!queued) throw new HttpError(409, "Apply lease or workspace changed before configure handoff");
  return true;
}

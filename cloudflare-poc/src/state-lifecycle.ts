import { HttpError, now } from "./http";

interface StateLifecycleEnv {
  DB: D1Database;
  STATE: R2Bucket;
}

/** Caller must authorize state:delete on this version's workspace first. */
export async function deleteHistoricalState(
  env: StateLifecycleEnv,
  versionID: string,
  workspaceID: string,
  actorID: string,
): Promise<Response> {
  const deleted = await env.DB.prepare(
    "UPDATE state_versions SET deleted_at = ?, deleted_by = ?" +
    " WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL" +
    " AND (committed_at IS NOT NULL OR grant_expires <= unixepoch())" +
    " AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = state_versions.workspace_id" +
    " AND w.latest_version = state_versions.id)" +
    " AND NOT EXISTS (SELECT 1 FROM managed_runs r WHERE r.base_version = state_versions.id" +
    " AND r.status IN ('queued', 'planning', 'planned', 'apply_queued', 'applying')) RETURNING id",
  ).bind(now(), actorID, versionID, workspaceID).first<{ id: string }>();
  if (deleted) return new Response(null, { status: 204 });

  const existing = await env.DB.prepare(
    "SELECT id FROM state_versions WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL",
  ).bind(versionID, workspaceID).first();
  if (!existing) throw new HttpError(404, "State version not found");
  throw new HttpError(409, "Current state, an active upload, or a state used by an active run cannot be deleted");
}

/** Delete ciphertext after the transactional tombstone; failed deletes are retried. */
export async function reapDeletedStates(env: StateLifecycleEnv): Promise<void> {
  const pending = await env.DB.prepare(
    "SELECT id, object_key FROM state_versions WHERE deleted_at IS NOT NULL" +
    " AND deletion_cleaned_at IS NULL ORDER BY deleted_at, id LIMIT 50",
  ).all<{ id: string; object_key: string | null }>();
  for (const state of pending.results) {
    if (state.object_key) {
      const owner = crypto.randomUUID();
      const claim = await env.DB.prepare("INSERT INTO state_object_deletion_claims (object_key,owner,expires_at)" +
        " SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM state_versions WHERE object_key = ? AND deleted_at IS NULL)" +
        " AND NOT EXISTS (SELECT 1 FROM state_versions s JOIN deleted_workspaces d ON d.workspace_id = s.workspace_id" +
        " WHERE s.object_key = ? AND d.deleted_at > ?)" +
        " ON CONFLICT(object_key) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at" +
        " WHERE state_object_deletion_claims.expires_at <= unixepoch() RETURNING object_key")
        .bind(state.object_key, owner, now() + 60, state.object_key, state.object_key, now() - 30 * 24 * 60 * 60).first();
      if (!claim) {
        const retained = await env.DB.prepare("SELECT 1 FROM state_versions s JOIN deleted_workspaces d ON d.workspace_id = s.workspace_id" +
          " WHERE s.object_key = ? AND d.deleted_at > ? LIMIT 1").bind(state.object_key, now() - 30 * 24 * 60 * 60).first();
        if (retained) continue;
        const live = await env.DB.prepare("SELECT 1 FROM state_versions WHERE object_key = ? AND deleted_at IS NULL LIMIT 1")
          .bind(state.object_key).first();
        if (!live) continue;
      } else {
        await env.STATE.delete(state.object_key);
        await env.DB.batch([
          env.DB.prepare("UPDATE state_versions SET deletion_cleaned_at = ? WHERE id = ?" +
            " AND deleted_at IS NOT NULL AND deletion_cleaned_at IS NULL").bind(now(), state.id),
          env.DB.prepare("DELETE FROM state_object_deletion_claims WHERE object_key = ? AND owner = ?")
            .bind(state.object_key, owner),
        ]);
        continue;
      }
    }
    await env.DB.prepare(
      "UPDATE state_versions SET deletion_cleaned_at = ? WHERE id = ?" +
      " AND deleted_at IS NOT NULL AND deletion_cleaned_at IS NULL",
    ).bind(now(), state.id).run();
  }
}

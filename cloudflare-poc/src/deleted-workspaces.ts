import { body, HttpError, json, now, record, string } from "./http";
import type { ControlEnv } from "./control";

const retentionSeconds = 30 * 24 * 60 * 60;

// The caller authorizes workspace deletion before invoking this operation.
// A tombstone keeps all referenced state and transfer rows available for recovery.
export async function deleteWorkspace(env: ControlEnv, workspaceID: string, actor: string,
  tokenHash?: string): Promise<Response> {
  const deleted = await env.DB.prepare(
    "UPDATE workspaces SET name = '~deleted-' || id, deleted_at = ?, deleted_by = ?, fence = fence + 1" +
    " WHERE id = ? AND deleted_at IS NULL AND lock_owner IS NULL AND state_diverged = 0" +
    " AND NOT EXISTS (SELECT 1 FROM managed_runs r WHERE r.workspace_id = workspaces.id" +
    " AND r.status IN ('queued','planning','planned','apply_queued','applying'))" +
    " AND (? NOT LIKE 'usr-%' OR EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id = g.principal_id" +
    " WHERE g.principal_id = ? AND g.workspace_id = workspaces.id AND g.capability = 'workspace:delete'" +
    " AND t.token_hash = ? AND t.revoked_at IS NULL AND t.expires_at > unixepoch())) RETURNING id",
  ).bind(now(), actor, workspaceID, actor, actor, tokenHash ?? null).first();
  if (deleted) return new Response(null, { status: 204 });
  const existing = await env.DB.prepare("SELECT id FROM workspaces WHERE id = ? AND deleted_at IS NULL").bind(workspaceID).first();
  if (!existing) throw new HttpError(404, "Workspace not found");
  throw new HttpError(409, "Workspace is locked, active, divergent, or no longer authorized");
}

type MarkerRow = {
  workspace_id: string; original_name: string; deleted_at: number; deleted_by: string;
  restored_workspace_id: string | null; restored_at: number | null; restored_by: string | null; restored_ids: string;
  execution_mode: string; working_directory: string; engine_version: string; last_serial: number | null; lineage: string | null;
  state_versions_available: number;
};

const markerQuery = "SELECT d.*, w.execution_mode, w.working_directory, w.engine_version," +
  " (SELECT s.serial FROM state_versions s WHERE s.workspace_id=d.workspace_id AND s.committed_at IS NOT NULL ORDER BY s.serial DESC LIMIT 1) AS last_serial," +
  " (SELECT s.lineage FROM state_versions s WHERE s.workspace_id=d.workspace_id AND s.committed_at IS NOT NULL ORDER BY s.serial DESC LIMIT 1) AS lineage," +
  " (SELECT count(*) FROM state_versions s WHERE s.workspace_id=d.workspace_id AND s.committed_at IS NOT NULL AND s.deleted_at IS NULL) AS state_versions_available," +
  " (SELECT h.restored_at FROM workspace_restore_history h WHERE h.source_workspace_id=d.workspace_id ORDER BY h.restored_at DESC, h.rowid DESC LIMIT 1) AS restored_at," +
  " (SELECT h.restored_by FROM workspace_restore_history h WHERE h.source_workspace_id=d.workspace_id ORDER BY h.restored_at DESC, h.rowid DESC LIMIT 1) AS restored_by," +
  " COALESCE((SELECT json_group_array(h.restored_workspace_id) FROM workspace_restore_history h WHERE h.source_workspace_id=d.workspace_id), '[]') AS restored_ids" +
  " FROM deleted_workspaces d JOIN workspaces w ON w.id=d.workspace_id";
const bareWorkspaceID = (id: string) => id.startsWith("ws-") ? id.slice(3) : id;
function markerResource(m: MarkerRow) {
  return { id: bareWorkspaceID(m.workspace_id), type: "deleted-workspaces", attributes: {
    "workspace-id": bareWorkspaceID(m.workspace_id), "workspace-name": m.original_name,
    "deleted-at": new Date(m.deleted_at * 1000).toISOString(), "deleted-by": m.deleted_by,
    "marker-reason": "deleted", "last-serial": m.last_serial, lineage: m.lineage,
    "state-versions-available": m.state_versions_available,
    "age-days": Math.round((now() - m.deleted_at) / 86400 * 100) / 100,
    "restorable-until": new Date((m.deleted_at + retentionSeconds) * 1000).toISOString(),
    settings: { execution_mode: m.execution_mode, working_directory: m.working_directory, engine_version: m.engine_version },
    "variable-names": [], "restored-to": JSON.parse(m.restored_ids),
    "restored-at": m.restored_at === null ? null : new Date(m.restored_at * 1000).toISOString(),
    "restored-by": m.restored_by,
  }};
}

// The route invokes admin authorization before calling these helpers.
export async function listDeletedWorkspaces(env: ControlEnv, request?: Request): Promise<Response> {
  const params = request ? new URL(request.url).searchParams : new URLSearchParams();
  const rawSize = params.get("page[size]");
  const parsedSize = rawSize !== null && /^[-+]?\d+$/.test(rawSize.trim()) ? Number(rawSize) : 0;
  const size = Number.isSafeInteger(parsedSize) && parsedSize > 0 ? Math.min(parsedSize, 100) : null;
  const rawNumber = params.get("page[number]");
  const parsedNumber = rawNumber !== null && /^[-+]?\d+$/.test(rawNumber.trim()) ? Number(rawNumber) : 1;
  const page = Number.isSafeInteger(parsedNumber) && parsedNumber > 0 ? parsedNumber : 1;
  const cutoff = now() - retentionSeconds;
  const total = (await env.DB.prepare("SELECT count(*) AS n FROM deleted_workspaces WHERE deleted_at > ?").bind(cutoff).first<{n: number}>())?.n ?? 0;
  const sql = markerQuery + " WHERE d.deleted_at > ? ORDER BY d.deleted_at DESC, d.workspace_id" + (size === null ? "" : " LIMIT ? OFFSET ?");
  const query = env.DB.prepare(sql);
  const entries = await (size === null ? query.bind(cutoff) : query.bind(cutoff, size, (page - 1) * size)).all<MarkerRow>();
  return json({ data: entries.results.map(markerResource), meta: { pagination: {
    "current-page": size === null ? 1 : page, "page-size": size ?? (total || 1),
    "total-count": total, "total-pages": size === null ? 1 : Math.ceil(total / size),
  } } });
}

export async function getDeletedWorkspace(env: ControlEnv, workspaceID: string): Promise<Response> {
  const id = workspaceID.startsWith("ws-") ? workspaceID : "ws-" + workspaceID;
  const entry = await env.DB.prepare(markerQuery + " WHERE d.workspace_id = ? AND d.deleted_at > ?")
    .bind(id, now() - retentionSeconds).first<MarkerRow>();
  if (!entry) throw new HttpError(404, "Deleted workspace not found");
  return json({ data: markerResource(entry) });
}

// Historical ciphertext is eligible for deletion only after its 30-day window.
// The state reaper retains objects still referenced by restored workspaces.
export async function expireDeletedWorkspaceStates(env: ControlEnv): Promise<void> {
  const cutoff = now() - retentionSeconds;
  await env.DB.prepare("UPDATE state_versions SET deleted_at = ?, deleted_by = 'retention-reaper'" +
    " WHERE id IN (SELECT s.id FROM state_versions s JOIN deleted_workspaces d ON d.workspace_id = s.workspace_id" +
    " WHERE d.deleted_at <= ? AND s.deleted_at IS NULL ORDER BY d.deleted_at, s.id LIMIT 50)")
    .bind(now(), cutoff).run();
}

interface RecoveryState {
  id: string;
  object_key: string | null;
  upload_id: string | null;
  serial: number;
}

export async function restoredTransfer<T>(env: ControlEnv, transferID: string, versionID: string): Promise<T | null> {
  return env.DB.prepare("SELECT t.* FROM transfers t WHERE t.id = ? AND (t.version_id = ? OR EXISTS (" +
    " SELECT 1 FROM state_versions restored JOIN state_versions source ON source.id = restored.source_version_id" +
    " WHERE restored.id = ? AND restored.deleted_at IS NULL AND restored.upload_id = t.id" +
    " AND source.id = t.version_id AND restored.object_key = source.object_key AND source.upload_id = t.id))")
    .bind(transferID, versionID, versionID).first<T>();
}

// Restored rows reference the same immutable ciphertext objects and wrapped
// keys. source_version_id records their origin for authorized reads and
// reference-aware deletion; no additional object or reused data key is created.
export async function restoreWorkspace(request: Request, env: ControlEnv, workspaceID: string, actor: string): Promise<Response> {
  workspaceID = workspaceID.startsWith("ws-") ? workspaceID : "ws-" + workspaceID;
  const payload = request.body ? await body(request) : {};
  const data = payload.data === undefined ? {} : record(payload.data);
  const attrs = data.attributes === undefined ? {} : record(data.attributes);
  const force = Boolean(attrs.force);
  const requested = attrs.name === undefined ? undefined :
    string(attrs.name, /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,89}$/, "workspace name");
  const marker = await env.DB.prepare("SELECT d.*, w.latest_version, w.execution_mode, w.working_directory, w.engine_version" +
    " FROM deleted_workspaces d JOIN workspaces w ON w.id = d.workspace_id" +
    " WHERE d.workspace_id = ? AND d.deleted_at > ? AND w.deleted_at IS NOT NULL")
    .bind(workspaceID, now() - retentionSeconds).first<{
      original_name: string; restored_workspace_id: string | null; latest_version: string | null;
      execution_mode: string; working_directory: string; engine_version: string;
    }>();
  if (!marker) throw new HttpError(404, "Deleted workspace not found");
  if (marker.restored_workspace_id && !force) throw new HttpError(409, "Workspace has already been restored");
  let name = requested ?? marker.original_name;
  if (await env.DB.prepare("SELECT id FROM workspaces WHERE name = ?").bind(name).first()) {
    if (requested) throw new HttpError(409, "Workspace name already exists");
    name = name.slice(0, 75) + "-restored-" + crypto.randomUUID().slice(0, 8);
  }
  const states = await env.DB.prepare("SELECT id, object_key, upload_id, serial FROM state_versions" +
    " WHERE workspace_id = ? AND committed_at IS NOT NULL AND deleted_at IS NULL ORDER BY serial DESC LIMIT 20")
    .bind(workspaceID).all<RecoveryState>();
  const candidates = states.results;
  if (!candidates.length) throw new HttpError(409, "No state could be recovered for this workspace");
  const older = await env.DB.prepare("SELECT id, object_key, serial FROM state_versions" +
    " WHERE workspace_id = ? AND committed_at IS NOT NULL AND deleted_at IS NULL ORDER BY serial DESC LIMIT -1 OFFSET 20")
    .bind(workspaceID).all<RecoveryState>();
  const source: RecoveryState[] = [];
  const missing: {key: string | null; reason: string}[] = [];
  for (const state of candidates) {
    if (!state.object_key || !state.upload_id || !await env.STATE.head(state.object_key)) {
      missing.push({key: state.object_key, reason: "Recoverable state content is unavailable"});
    } else source.push(state);
  }
  if (!source.length) throw new HttpError(409, "No state could be recovered for this workspace");
  if (marker.latest_version && !source.some(state => state.id === marker.latest_version)) {
    throw new HttpError(409, "Current state version is unavailable for restore");
  }
  const newID = "ws-" + crypto.randomUUID();
  const ids = new Map(source.map(state => [state.id, "sv-" + crypto.randomUUID()]));
  const sourceCondition = source.length ? " AND (SELECT count(*) FROM state_versions WHERE workspace_id = ?" +
    " AND id IN (" + source.map(() => "?").join(",") + ") AND committed_at IS NOT NULL AND deleted_at IS NULL) = ?" : "";
  const insert = env.DB.prepare("INSERT INTO workspaces (id, name, execution_mode, working_directory, engine_version, created_at)" +
    " SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM deleted_workspaces WHERE workspace_id = ?" +
    " AND (? = 1 OR restored_workspace_id IS NULL) AND deleted_at > ?)" +
    " AND NOT EXISTS (SELECT 1 FROM state_versions s JOIN state_object_deletion_claims c ON c.object_key = s.object_key" +
    " WHERE s.workspace_id = ? AND s.deleted_at IS NULL)" + sourceCondition +
    " ON CONFLICT(name) DO NOTHING RETURNING id").bind(newID, name, marker.execution_mode, marker.working_directory, marker.engine_version,
      now(), workspaceID, force ? 1 : 0, now() - retentionSeconds, workspaceID,
      ...(source.length ? [workspaceID, ...source.map(state => state.id), source.length] : []));
  const statements = [insert];
  for (const state of source) {
    statements.push(env.DB.prepare("INSERT INTO state_versions (id,workspace_id,actor,fence,serial,lineage,md5,grant_expires," +
      "committed_at,upload_id,object_key,plain_size,sha256,created_at,source_version_id)" +
      " SELECT ?, ?, ?, 0, serial, lineage, md5, 0, committed_at, upload_id, object_key, plain_size, sha256, created_at," +
      " COALESCE(source_version_id,id) FROM state_versions WHERE id = ? AND workspace_id = ?" +
      " AND EXISTS (SELECT 1 FROM workspaces WHERE id = ?) RETURNING id")
      .bind(ids.get(state.id), newID, actor, state.id, workspaceID, newID));
  }
  statements.push(env.DB.prepare("UPDATE workspaces SET latest_version = ? WHERE id = ?")
    .bind(marker.latest_version ? ids.get(marker.latest_version) : null, newID));
  statements.push(env.DB.prepare("UPDATE deleted_workspaces SET restored_workspace_id = ? WHERE workspace_id = ?" +
    " AND EXISTS (SELECT 1 FROM workspaces WHERE id = ?)")
    .bind(newID, workspaceID, newID));
  statements.push(env.DB.prepare("INSERT INTO workspace_restore_history (source_workspace_id, restored_workspace_id, restored_at, restored_by)" +
    " SELECT ?, id, ?, ? FROM workspaces WHERE id = ?").bind(workspaceID, now(), actor, newID));
  statements.push(env.DB.prepare("INSERT INTO audit SELECT ?, id, ?, 'workspace.restore', ? FROM workspaces WHERE id = ?")
    .bind(newID + ":restored", actor, now(), newID));
  const result = await env.DB.batch(statements);
  if (!result[0].results.length) throw new HttpError(409, "Workspace restore raced another change");
  return json({ data: { id: newID, type: "workspaces", attributes: {
    name, "restored-from": bareWorkspaceID(workspaceID), "state-versions-restored": source.length,
    "state-versions-skipped": [...older.results.map(state => ({ key: state.object_key, reason: "beyond the 20-version restore cap" })), ...missing],
    suppressed: [], "dropped-references": [],
  } } }, 201);
}

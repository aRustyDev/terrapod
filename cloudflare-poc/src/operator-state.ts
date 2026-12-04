import { HttpError, now } from "./http";

interface OperatorStateEnv { DB: D1Database }
export interface OperatorIdentity { id: string; tokenHash?: string; administrator: boolean }
export interface OperatorPreview { currentVersion: string | null; nextSerial: number; lineage: string | null; sourceVersion: string | null; fence: number }

// The caller must first authenticate and authorize state:write. This preview
// is advisory: reserveOperatorState rechecks every value in its D1 statement.
export async function previewOperatorState(env: OperatorStateEnv, workspace: string, source: string | null): Promise<OperatorPreview> {
  const row = await env.DB.prepare(
    "SELECT w.latest_version, w.lock_owner, w.state_diverged, w.fence, current.lineage," +
    " (SELECT COALESCE(MAX(s.serial), 0) + 1 FROM state_versions s WHERE s.workspace_id = w.id AND s.deleted_at IS NULL) AS next_serial" +
    " FROM workspaces w LEFT JOIN state_versions current ON current.id = w.latest_version AND current.deleted_at IS NULL WHERE w.id = ? AND w.deleted_at IS NULL",
  ).bind(workspace).first<{ latest_version: string | null; lock_owner: string | null; state_diverged: number; fence: number; lineage: string | null; next_serial: number }>();
  if (!row) throw new HttpError(404, "Workspace not found");
  if (row.lock_owner || row.state_diverged) throw new HttpError(409, "Workspace is locked or requires recovery");
  if (!Number.isSafeInteger(row.next_serial)) throw new HttpError(409, "State serial is exhausted");
  if (source) {
    const old = await env.DB.prepare("SELECT id FROM state_versions WHERE id = ? AND workspace_id = ? AND committed_at IS NOT NULL AND deleted_at IS NULL")
      .bind(source, workspace).first();
    if (!old) throw new HttpError(404, "Source state version not found");
  }
  return { currentVersion: row.latest_version, nextSerial: row.next_serial, lineage: row.lineage, sourceVersion: source, fence: row.fence };
}

export interface OperatorReservation {
  workspace: string;
  expectedVersion: string | null;
  sourceVersion: string | null;
  serial: number;
  lineage: string;
  md5: string;
  reason: string;
  kind: "manual" | "rollback";
  inputDigest?: string;
  expectedFence?: number;
}

// The returned version is not uploadable until the existing transfer routes
// recognize operator fences and recheck the originating principal at commit.
export async function reserveOperatorState(env: OperatorStateEnv, identity: OperatorIdentity, input: OperatorReservation): Promise<string> {
  if (!/^ws-[a-f0-9-]{36}$/.test(input.workspace) || !Number.isSafeInteger(input.serial) || input.serial < 1 ||
      !/^[a-zA-Z0-9._:-]{1,128}$/.test(input.lineage) || !/^[a-f0-9]{32}$/.test(input.md5) ||
      typeof input.reason !== "string" || !input.reason.trim() || input.reason.length > 500 ||
      !["manual", "rollback"].includes(input.kind) || (input.kind === "rollback") !== Boolean(input.sourceVersion) ||
      (input.inputDigest !== undefined && !/^[a-f0-9]{64}$/.test(input.inputDigest)) ||
      (input.kind === "rollback" && (!Number.isSafeInteger(input.expectedFence) || input.expectedFence! < 0)) ||
      (input.expectedVersion !== null && !/^sv-[a-f0-9-]{36}$/.test(input.expectedVersion)) ||
      (input.sourceVersion !== null && !/^sv-[a-f0-9-]{36}$/.test(input.sourceVersion)) ||
      (!identity.administrator && (!identity.id.startsWith("usr-") || !identity.tokenHash))) {
    throw new HttpError(422, "Invalid operator state reservation");
  }
  const version = "sv-" + crypto.randomUUID();
  const created = now();
  const reservation = await env.DB.prepare(
    "INSERT INTO state_versions (id, workspace_id, actor, fence, serial, lineage, md5, grant_expires, created_at," +
    " identity_token_hash, operator_kind, operator_principal, operator_source, operator_reason, operator_input_sha256, operator_previous_version)" +
    " SELECT ?, w.id, ?, w.fence + 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM workspaces w" +
    " LEFT JOIN state_versions current ON current.id = w.latest_version AND current.deleted_at IS NULL" +
    " WHERE w.id = ? AND w.deleted_at IS NULL AND w.lock_owner IS NULL AND w.state_diverged = 0 AND w.latest_version IS ?" +
    " AND (? IS NULL OR w.fence = ?)" +
    " AND ? = (SELECT COALESCE(MAX(s.serial), 0) + 1 FROM state_versions s WHERE s.workspace_id = w.id AND s.deleted_at IS NULL)" +
    " AND (current.id IS NULL OR current.lineage = ?)" +
    " AND (? IS NULL OR EXISTS (SELECT 1 FROM state_versions source WHERE source.id = ? AND source.workspace_id = w.id" +
    " AND source.committed_at IS NOT NULL AND source.deleted_at IS NULL AND source.lineage = ?))" +
    " AND (? = 1 OR EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id = g.principal_id" +
    " WHERE g.principal_id = ? AND g.workspace_id = w.id AND g.capability = 'state:write' AND t.token_hash = ?" +
    " AND t.revoked_at IS NULL AND t.expires_at > unixepoch()))" +
    " AND (? <> 'rollback' OR ? = 1 OR EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id = g.principal_id" +
    " WHERE g.principal_id = ? AND g.workspace_id = w.id AND g.capability = 'state:read' AND t.token_hash = ?" +
    " AND t.revoked_at IS NULL AND t.expires_at > unixepoch())) RETURNING id",
  ).bind(version, "operator:" + version, input.serial, input.lineage, input.md5, created + 900, created,
    identity.tokenHash ?? null, input.kind, identity.id, input.sourceVersion, input.reason.trim(), input.inputDigest ?? null, input.expectedVersion,
    input.workspace, input.expectedVersion, input.expectedFence ?? null, input.expectedFence ?? null, input.serial, input.lineage, input.sourceVersion, input.sourceVersion, input.lineage,
    Number(identity.administrator), identity.id, identity.tokenHash ?? null,
    input.kind, Number(identity.administrator), identity.id, identity.tokenHash ?? null).first<{ id: string }>();
  if (!reservation) throw new HttpError(409, "Workspace state or authorization changed");
  return reservation.id;
}

// A receipt is usable only while its result is still current and the same
// principal's grant and token remain valid. Callers must authenticate first.
export async function findOperatorReceipt(env: OperatorStateEnv, identity: OperatorIdentity, workspace: string, digest: string): Promise<string | null> {
  if (!/^[a-f0-9]{64}$/.test(digest) || (!identity.administrator && (!identity.id.startsWith("usr-") || !identity.tokenHash))) {
    throw new HttpError(422, "Invalid operator receipt lookup");
  }
  const row = await env.DB.prepare(
    "SELECT r.version_id FROM operator_state_receipts r JOIN workspaces w ON w.id = r.workspace_id" +
    " JOIN state_versions s ON s.id = r.version_id AND s.workspace_id = w.id AND s.committed_at IS NOT NULL AND s.deleted_at IS NULL" +
    " WHERE r.workspace_id = ? AND r.principal_id = ? AND r.input_sha256 = ? AND w.deleted_at IS NULL AND w.latest_version = r.version_id" +
    " AND (? = 1 OR EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id = g.principal_id" +
    " WHERE g.principal_id = ? AND g.workspace_id = w.id AND g.capability = 'state:write' AND t.token_hash = ?" +
    " AND t.revoked_at IS NULL AND t.expires_at > unixepoch()))" +
    " AND (s.operator_kind <> 'rollback' OR ? = 1 OR EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id = g.principal_id" +
    " WHERE g.principal_id = ? AND g.workspace_id = w.id AND g.capability = 'state:read' AND t.token_hash = ?" +
    " AND t.revoked_at IS NULL AND t.expires_at > unixepoch()))",
  ).bind(workspace, identity.id, digest, Number(identity.administrator), identity.id, identity.tokenHash ?? null,
    Number(identity.administrator), identity.id, identity.tokenHash ?? null).first<{ version_id: string }>();
  return row?.version_id ?? null;
}

// Expired grants can no longer commit. Advancing the fence releases only the
// exact operator lock tied to that proposal, including after process restart.
export async function reapExpiredOperatorReservations(env: OperatorStateEnv): Promise<void> {
  await env.DB.prepare(
    "UPDATE workspaces SET lock_owner = NULL, fence = fence + 1 WHERE id IN (" +
    " SELECT w.id FROM workspaces w JOIN state_versions s ON s.workspace_id = w.id AND s.actor = w.lock_owner AND s.fence = w.fence" +
    " WHERE s.operator_kind IS NOT NULL AND s.committed_at IS NULL AND s.grant_expires <= unixepoch()" +
    " ORDER BY s.grant_expires LIMIT 50)",
  ).bind().run();
}

import { HttpError, type Capability } from "./contracts";

export const ansibleCapabilities: readonly Capability[] = [
  "run:read", "run:apply", "run:cancel", "ansible:manage", "ansible:approve",
];

export interface TerraPodIdentity {
  // Trusted system operations use current grants without a browser session.
  tokenHash?: string;
}

interface QueryFragment {
  sql: string;
  values: string[];
}

export async function authenticateTerraPod(db: D1Database, request: Request) {
  const raw = request.headers.get("authorization")?.match(/^Bearer (cli\.[A-Za-z0-9_-]{43})$/)?.[1];
  if (!raw) throw new HttpError(401, "Authentication required");
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  const tokenHash = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
  const actor = await db.prepare(
    "SELECT principal_id FROM identity_tokens WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > unixepoch()",
  ).bind(tokenHash).first<string>("principal_id");
  if (!actor) throw new HttpError(401, "Authentication required");
  return { actor, tokenHash };
}

function workspaceGrantQuery(actor: string, workspace: string, identity: TerraPodIdentity | undefined): QueryFragment {
  if (!identity) return { sql: "FROM ansible_grants WHERE actor = ? AND workspace = ?", values: [actor, workspace] };
  const sql = "FROM identity_grants AS g JOIN workspaces AS w ON w.id = g.workspace_id" +
    " WHERE g.principal_id = ? AND g.workspace_id = ? AND w.deleted_at IS NULL";
  if (!identity.tokenHash) return { sql, values: [actor, workspace] };
  return {
    sql: sql + " AND EXISTS (SELECT 1 FROM identity_tokens AS t WHERE t.token_hash = ?" +
      " AND t.principal_id = g.principal_id AND t.revoked_at IS NULL AND t.expires_at > unixepoch())",
    values: [actor, workspace, identity.tokenHash],
  };
}

export async function workspaceCapabilities(db: D1Database, actor: string, workspace: string, identity?: TerraPodIdentity) {
  const { sql, values } = workspaceGrantQuery(actor, workspace, identity);
  const { results } = await db.prepare("SELECT capability " + sql).bind(...values).all<{ capability: string }>();
  if (!results.length) throw new HttpError(404, "Workspace resource not found");
  return ansibleCapabilities.filter(capability => results.some(row => row.capability === capability));
}

export function workspaceGrantCheck(actor: string, workspace: string, capability: Capability, identity?: TerraPodIdentity): QueryFragment {
  const { sql, values } = workspaceGrantQuery(actor, workspace, identity);
  return { sql: "EXISTS (SELECT 1 " + sql + " AND capability = ?)", values: [...values, capability] };
}

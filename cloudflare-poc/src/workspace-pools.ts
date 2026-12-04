import { HttpError } from "./http";
import type { ControlEnv, Workspace } from "./control";

const poolID = /^apool-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export function workspacePoolInput(attributes: Record<string, unknown>): string[] | undefined {
  const single = attributes["agent-pool-id"];
  const multiple = attributes["agent-pool-ids"];
  if (single === undefined && multiple === undefined) return undefined;
  if (single !== undefined && multiple !== undefined) throw new HttpError(422, "Supply one pool assignment format");
  const values = multiple === undefined ? (single === null ? [] : [single]) : multiple;
  if (!Array.isArray(values) || values.length > 100 ||
      values.some(value => typeof value !== "string" || !poolID.test(value)) || new Set(values).size !== values.length) {
    throw new HttpError(422, "Invalid pool assignment");
  }
  return values as string[];
}

export async function workspacePools(env: ControlEnv, workspaceID: string): Promise<string[]> {
  const rows = await env.DB.prepare("SELECT pool_id FROM workspace_pool_assignments WHERE workspace_id = ? ORDER BY priority")
    .bind(workspaceID).all<{ pool_id: string }>();
  return rows.results.map(row => row.pool_id);
}

// update must be the authorized workspace INSERT or guarded UPDATE with
// pool_update_nonce set to a fresh random nonce and RETURNING *. All statements
// commit as one D1 batch; a no-op INSERT or UPDATE cannot modify assignments.
export async function updateWorkspacePools(env: ControlEnv, update: D1PreparedStatement, workspaceID: string,
  nonce: string, pools: string[]): Promise<Workspace | null> {
  if (pools.length) {
    const placeholders = pools.map(() => "?").join(",");
    const count = await env.DB.prepare("SELECT count(*) AS total FROM listener_pools WHERE id IN (" + placeholders + ")" +
      " AND NOT EXISTS (SELECT 1 FROM configure_listener_pools WHERE pool_id=listener_pools.id)")
      .bind(...pools).first<{ total: number }>();
    if (count?.total !== pools.length) throw new HttpError(422, "Agent pool not found");
  }
  const guard = "EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND pool_update_nonce = ?)";
  const statements = [update,
    env.DB.prepare("DELETE FROM workspace_pool_assignments WHERE workspace_id = ? AND " + guard)
      .bind(workspaceID, workspaceID, nonce),
    ...pools.map((id, index) => env.DB.prepare(
      "INSERT INTO workspace_pool_assignments (workspace_id,pool_id,priority) SELECT ?,?,? WHERE " + guard,
    ).bind(workspaceID, id, index, workspaceID, nonce)),
  ];
  const result = await env.DB.batch<Workspace>(statements);
  return result[0].results[0] ?? null;
}

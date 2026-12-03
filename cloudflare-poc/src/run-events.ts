import { json } from "./http";
import type { Run } from "./runs";

/** Caller must authorize run:read on the resolved run's workspace. */
export async function runEvents(env: { DB: D1Database }, run: Run): Promise<Response> {
  const rows = await env.DB.prepare(
    "SELECT ordinal, action, created_at FROM run_status_events WHERE run_id = ? ORDER BY ordinal",
  ).bind(run.id).all<{ ordinal: number; action: string; created_at: number }>();
  return json({ data: rows.results.map(event => ({
    id: "re-" + run.id.slice(4) + "-" + event.ordinal,
    type: "run-events",
    attributes: { action: event.action, "created-at": new Date(event.created_at * 1000).toISOString() },
    relationships: { run: { data: { id: run.id, type: "runs" } } },
  })) });
}

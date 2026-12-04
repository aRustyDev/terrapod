import { createHash, createHmac } from "node:crypto";
import type { ControlEnv } from "./control";
import { body, hash, HttpError, now } from "./http";
import { activeListener } from "./listener-enrollment";

export type ConfigureListener = { id: string; namespace: string; fingerprint: string; pool: string };
type Pending = { id: string; workspace_id: string };
type Attempt = { lease_nonce: string };

const available = `SELECT r.id, r.workspace_id FROM configure_runs r JOIN workspaces w ON w.id=r.workspace_id
  WHERE r.listener_pool_id=? AND r.execution='private' AND r.status='queued' AND w.deleted_at IS NULL
  AND w.lock_owner='configure:' || r.id AND w.fence=r.fence`;
const currentFence = `EXISTS (SELECT 1 FROM workspaces w
  WHERE w.id=configure_runs.workspace_id AND w.deleted_at IS NULL
  AND w.lock_owner='configure:' || configure_runs.id AND w.fence=configure_runs.fence)`;

export async function configureListenerPool(env: ControlEnv, listenerID: string): Promise<string | null> {
  const pool = await env.DB.prepare(`SELECT p.pool_id FROM configure_listener_pools p
    JOIN listener_names n ON n.pool_id=p.pool_id WHERE n.listener_id=?`).bind(listenerID).first<{ pool_id: string }>();
  return pool?.pool_id ?? null;
}

function leaseToken(env: ControlEnv, id: string, nonce: string): string {
  const credential = createHmac("sha384", env.RUNNER_TOKEN).update(`terrapod.configure-attempt:${id}:${nonce}`).digest("hex");
  return `configurelease.${id}.${credential}`;
}

export function configureJobName(id: string): string {
  return "tprun-" + createHash("sha256").update(id.slice(4)).digest("hex").slice(0, 16) + "-configure";
}

export function configureQueued(env: ControlEnv, pool: string) {
  return env.DB.prepare(available + " ORDER BY r.created_at, r.id LIMIT 1").bind(pool).first<Pending>();
}

export async function claimListenerConfigure(env: ControlEnv, listener: ConfigureListener): Promise<Response> {
  const candidate = await configureQueued(env, listener.pool);
  if (!candidate) return new Response(null, { status: 204 });
  const nonce = crypto.randomUUID();
  const token = leaseToken(env, candidate.id, nonce);
  const requested = Number(env.CONFIGURE_POOL_LEASE_SECONDS);
  const duration = Number.isInteger(requested) && requested >= 30 && requested <= 1200 ? requested : 1200;
  const timestamp = now();
  const claimed = await env.DB.prepare(`UPDATE configure_runs SET status='running',listener_id=?,lease_hash=?,
    lease_nonce=?,lease_expires=?,updated_at=?
    WHERE id=? AND status='queued' AND listener_pool_id=? AND ${currentFence} AND ${activeListener} RETURNING id`)
    .bind(listener.id, hash(token).toString("hex"), nonce, timestamp + duration, timestamp,
      candidate.id, listener.pool, listener.id, listener.fingerprint, listener.fingerprint).first();
  if (!claimed) return new Response(null, { status: 204 });
  // beta.7 builds configure through the Terraform strategy and expects a run- UUID.
  return Response.json({ data: { id: "run-" + candidate.id.slice(4), type: "runs", attributes: {
    phase: "configure", engine: "terraform", "workspace-id": candidate.workspace_id,
    "timeout-minutes": 12, "resource-cpu": "250m", "resource-memory": "512Mi",
  } } }, { headers: { "cache-control": "no-store" } });
}

export async function configureListenerRun(
  request: Request, env: ControlEnv, listener: ConfigureListener, id: string, action: string | undefined,
): Promise<Response> {
  const scope = [id, listener.pool, listener.id, listener.id, listener.fingerprint, listener.fingerprint] as const;
  const active = `id=? AND listener_pool_id=? AND listener_id=? AND lease_expires>unixepoch() AND ${activeListener}`;
  if (action === "runner-token" && request.method === "POST") {
    if ((await body(request, 2048)).phase !== "configure") throw new HttpError(409, "Configure phase required");
    const attempt = await env.DB.prepare(`SELECT lease_nonce FROM configure_runs WHERE ${active}
      AND status='running' AND ${currentFence}`).bind(...scope).first<Attempt>();
    if (!attempt) throw new HttpError(409, "Configure attempt is inactive");
    return Response.json({ token: leaseToken(env, id, attempt.lease_nonce) }, { headers: { "cache-control": "no-store" } });
  }
  if (action === "job-launched" && request.method === "POST") {
    const input = await body(request, 2048);
    const expected = configureJobName(id);
    if (input.job_name !== expected || input.job_namespace !== listener.namespace) {
      throw new HttpError(422, "Job does not match the configure attempt");
    }
    const recorded = await env.DB.prepare(`UPDATE configure_runs SET job_name=? WHERE ${active}
      AND ((status='running' AND ${currentFence}) OR status='succeeded')
      AND (job_name IS NULL OR job_name=?) RETURNING id`).bind(expected, ...scope, expected).first();
    if (!recorded) throw new HttpError(409, "Configure attempt is inactive");
    return new Response(null, { status: 204 });
  }
  if (!action && request.method === "PATCH" && (await body(request)).status === "errored") {
    const updated = await env.DB.prepare(`UPDATE configure_runs SET status='failed', updated_at=unixepoch()
      WHERE ${active} AND status='running' AND ${currentFence} RETURNING id`).bind(...scope).first();
    if (!updated) throw new HttpError(409, "Configure attempt is inactive");
    return new Response(null, { status: 204 });
  }
  throw new HttpError(404, "Configure listener route not found");
}

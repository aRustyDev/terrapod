import type { ControlEnv } from './control';
import { body, equalSecret, hash, HttpError, json, now, record, requireBearer } from './http';
import { resolveSecretDelivery } from './secret-delivery';

type Run = { id: string; workspace_id: string; status: string; execution: string; fence: number; secret_version: string; playbook: string; inventory: string; lease_nonce: string; lease_expires: number; listener_pool_id: string | null; listener_id: string | null; job_name: string | null; created_at: number; updated_at: number };
const validID = /^cfg-[a-f0-9-]{36}$/;
const poolExists = `EXISTS (SELECT 1 FROM configure_listener_pools c WHERE c.pool_id=r.listener_pool_id)`;
const poolOwner = `EXISTS (SELECT 1 FROM listener_names n JOIN private_listeners l ON l.id=n.listener_id
  WHERE n.pool_id=r.listener_pool_id AND l.id=r.listener_id AND l.revoked=0)`;
const authorizedPool = `(r.listener_pool_id IS NULL OR (${poolExists} AND ${poolOwner}))`;
const selector = `SELECT r.workspace_id, r.id AS run_id, 'configure' AS phase, r.lease_nonce AS attempt_nonce,
 r.fence, s.id AS secret_version, s.delivery, s.ciphertext_sha256 FROM configure_runs r
 JOIN workspaces w ON w.id = r.workspace_id JOIN secret_versions s ON s.id = r.secret_version AND s.workspace_id = r.workspace_id
 WHERE r.id = ? AND r.lease_hash = ? AND r.lease_nonce = ? AND r.status = 'running' AND r.lease_expires > unixepoch()
 AND w.deleted_at IS NULL AND w.lock_owner = 'configure:' || r.id AND w.fence = r.fence AND ${authorizedPool} AND s.delivery = 'configure-credentials'`;
function resource(r: Run) { return { data: { id: r.id, attributes: { status: r.status, execution: r.execution, 'workspace-id': r.workspace_id, 'secret-version': r.secret_version, 'created-at': r.created_at, 'updated-at': r.updated_at,
  ...(r.listener_pool_id ? { 'agent-pool-id': r.listener_pool_id, 'listener-id': r.listener_id, 'job-name': r.job_name } : {}),
} } }; }
async function authorize(request: Request, env: ControlEnv, id: string) {
  const authorization = request.headers.get('authorization') ?? '';
  if (!authorization.startsWith('Bearer ')) throw new HttpError(401, 'Authentication required');
  const token = authorization.slice(7);
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'configurelease' || parts[1] !== id || !parts[2]) throw new HttpError(401, 'Authentication required');
  const digest = hash(token).toString('hex');
  const row = await env.DB.prepare(`SELECT r.* FROM configure_runs r JOIN workspaces w ON w.id = r.workspace_id
    WHERE r.id = ? AND r.lease_hash = ? AND r.status = 'running' AND r.lease_expires > unixepoch()
    AND w.deleted_at IS NULL AND w.lock_owner = 'configure:' || r.id AND w.fence = r.fence AND ${authorizedPool}`).bind(id, digest).first<Run>();
  if (!row) throw new HttpError(403, 'Configure lease is not active');
  return { row, digest };
}
export async function configureRoutes(request: Request, env: ControlEnv, path: string): Promise<Response> {
  const internal = path.startsWith('/internal/configure/');
  if (!internal) requireBearer(request, env.ADMIN_TOKEN);
  let m = /^\/api\/v1\/workspaces\/([^/]+)\/configure-runs$/.exec(path);
  if (m && request.method === 'POST') {
    const input = await body(request); const inventory = record(input.inventory);
    const execution = input.execution ?? 'hosted';
    if (typeof input.playbook !== 'string' || !input.playbook || typeof input['secret-version'] !== 'string' || (execution !== 'hosted' && execution !== 'private')) throw new HttpError(422, 'Invalid configure run');
    const pool = input['agent-pool-id'];
    if (pool !== undefined && (execution !== 'private' || typeof pool !== 'string' || !/^apool-[a-f0-9-]{36}$/.test(pool))) {
      throw new HttpError(422, 'Configure agent pool requires private execution');
    }
    const id = 'cfg-' + crypto.randomUUID(); const t = now();
    const result = await env.DB.prepare(`INSERT INTO configure_runs (id,workspace_id,secret_version,playbook,inventory,execution,status,fence,created_at,updated_at,listener_pool_id)
      SELECT ?, w.id, s.id, ?, ?, ?, 'queued', w.fence + 1, ?, ?, ? FROM workspaces w JOIN secret_versions s ON s.workspace_id = w.id
      WHERE (w.id = ? OR w.name = ?) AND w.deleted_at IS NULL AND w.lock_owner IS NULL AND w.state_diverged = 0
      AND (? IS NULL OR EXISTS (SELECT 1 FROM configure_listener_pools c WHERE c.pool_id=?))
      AND s.id = ? AND s.delivery = 'configure-credentials' RETURNING *`)
      .bind(id,input.playbook,JSON.stringify(inventory),execution,t,t,pool ?? null,m[1],m[1],pool ?? null,pool ?? null,input['secret-version']).first<Run>();
    if (!result) throw new HttpError(409, 'Workspace or configure credentials unavailable');
    return json(resource(result), 201);
  }
  m = /^\/api\/v1\/configure-runs\/(cfg-[a-f0-9-]{36})(\/actions\/cancel)?$/.exec(path);
  if (m) {
    if (request.method === 'POST' && m[2]) await env.DB.prepare("UPDATE configure_runs SET status = 'cancelled', updated_at = ? WHERE id = ? AND status IN ('queued','running')").bind(now(),m[1]).run();
    else if (request.method !== 'GET' || m[2]) throw new HttpError(404, 'Not found');
    const row = await env.DB.prepare('SELECT * FROM configure_runs WHERE id = ?').bind(m[1]).first<Run>();
    if (!row) throw new HttpError(404, 'Not found'); return json(resource(row));
  }
  if (path === '/internal/configure/claim' && request.method === 'POST') {
    const header = request.headers.get('x-terrapod-run');
    const hosted = !!env.CONFIGURE_RUNNER_TOKEN && equalSecret(request.headers.get('authorization') ?? '', 'Bearer ' + env.CONFIGURE_RUNNER_TOKEN);
    requireBearer(request, hosted ? env.CONFIGURE_RUNNER_TOKEN : env.CONFIGURE_LISTENER_TOKEN);
    if (hosted && !header) throw new HttpError(422, 'Configure run header required');
    const id = header ?? (await body(request, undefined, { allowEmpty: true })).id;
    if (id !== undefined && (typeof id !== 'string' || !validID.test(id))) throw new HttpError(422, 'Invalid configure run');
    const nonce = crypto.randomUUID(); const runID = id as string | undefined;
    const candidate = await env.DB.prepare(`SELECT r.id FROM configure_runs r JOIN workspaces w ON w.id = r.workspace_id
      WHERE r.status = 'queued' AND r.execution = ? AND r.listener_pool_id IS NULL AND (? IS NULL OR r.id = ?) AND w.deleted_at IS NULL
      AND w.lock_owner = 'configure:' || r.id AND w.fence = r.fence ORDER BY r.created_at, r.id LIMIT 1`).bind(hosted ? 'hosted' : 'private',runID ?? null,runID ?? null).first<{id:string}>();
    if (!candidate) return new Response(null,{status:204});
    const token = 'configurelease.' + candidate.id + '.' + crypto.randomUUID() + crypto.randomUUID();
    const privateDuration = Number(env.CONFIGURE_PRIVATE_LEASE_SECONDS);
    const duration = !hosted && Number.isInteger(privateDuration) && privateDuration >= 5 && privateDuration <= 1200 ? privateDuration : 1200;
    const row = await env.DB.prepare(`UPDATE configure_runs SET status='running', lease_hash=?, lease_nonce=?, lease_expires=?, updated_at=?
      WHERE id=? AND status='queued' AND listener_pool_id IS NULL AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id=workspace_id AND w.deleted_at IS NULL AND w.lock_owner='configure:' || configure_runs.id AND w.fence=configure_runs.fence) RETURNING id`)
      .bind(hash(token).toString('hex'),nonce,now()+duration,now(),candidate.id).first();
    return row ? Response.json({id:candidate.id,token},{headers:{'cache-control':'no-store'}}) : new Response(null,{status:204});
  }
  m = /^\/internal\/configure\/runs\/(cfg-[a-f0-9-]{36})\/(config|secrets|liveness|complete)$/.exec(path);
  if (m) {
    const {row,digest} = await authorize(request,env,m[1]);
    if (m[2] === 'config' && request.method === 'GET') return Response.json({playbook:row.playbook,inventory:JSON.parse(row.inventory)},{headers:{'cache-control':'no-store'}});
    if (m[2] === 'secrets' && request.method === 'GET') return resolveSecretDelivery(env,{sql:selector,bindings:[row.id,digest,row.lease_nonce]});
    if (m[2] === 'liveness' && request.method === 'GET') return new Response(null,{status:204});
    if (m[2] === 'complete' && request.method === 'POST') {
      const input = await body(request); if (input.status !== 'succeeded' && input.status !== 'failed') throw new HttpError(422,'Invalid status');
      const done = await env.DB.prepare(`UPDATE configure_runs AS r SET status=?, updated_at=? WHERE id=? AND lease_hash=? AND lease_nonce=? AND status='running'
        AND lease_expires > unixepoch() AND ${authorizedPool} AND EXISTS (SELECT 1 FROM workspaces w
        WHERE w.id=r.workspace_id AND w.deleted_at IS NULL AND w.lock_owner='configure:' || r.id AND w.fence=r.fence) RETURNING id`).bind(input.status,now(),row.id,digest,row.lease_nonce).first();
      if (!done) throw new HttpError(403,'Configure lease is not active'); return new Response(null,{status:204});
    }
  }
  throw new HttpError(404,'Not found');
}
export async function reconcileConfigure(env: ControlEnv): Promise<void> {
  if (env.ANSIBLE_CONFIGURE_ENABLED !== 'true') return;
  await env.DB.prepare("UPDATE configure_runs SET status='failed', updated_at=unixepoch() WHERE status='running' AND lease_expires <= unixepoch()").run();
  await env.DB.prepare("UPDATE configure_runs SET status='failed', updated_at=unixepoch() WHERE status IN ('queued','running') AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id=workspace_id AND w.deleted_at IS NULL AND w.lock_owner='configure:' || configure_runs.id AND w.fence=configure_runs.fence)").run();
  await env.DB.prepare(`UPDATE configure_runs AS r SET status='failed', updated_at=unixepoch()
    WHERE r.listener_pool_id IS NOT NULL AND r.status IN ('queued','running')
    AND (NOT ${poolExists} OR (r.status='running' AND NOT ${poolOwner}))`).run();
  if (!env.COMPUTE || !env.CONFIGURE_RUNNER_TOKEN) return;
  const rows = await env.DB.prepare("SELECT id FROM configure_runs WHERE status='queued' AND execution='hosted' ORDER BY created_at LIMIT 100").all<{id:string}>();
  await Promise.all(rows.results.map(r => env.COMPUTE!.fetch('https://compute/configure/' + r.id,{method:'POST',headers:{authorization:'Bearer ' + env.CONFIGURE_RUNNER_TOKEN!}}).catch(() => undefined)));
}

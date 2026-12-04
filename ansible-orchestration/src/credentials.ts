import { timingSafeEqual } from 'node:crypto';
import { HttpError, type Launch, type Node } from './contracts';
import type { ControllerAdapters } from './store';
import type { Runner } from './runner';

export interface CredentialEnv { DB: D1Database; SECRET_DOCS?: R2Bucket; BROKER?: Fetcher; ANSIBLE_CREDENTIAL_KEY?: string }
type Pin = { id: string; version: string; digest?: string };
const encoder = new TextEncoder();
function configured(env: CredentialEnv) {
  if (!env.SECRET_DOCS || !env.BROKER || !env.ANSIBLE_CREDENTIAL_KEY || env.ANSIBLE_CREDENTIAL_KEY.length < 32) throw new HttpError(503, 'Credential delivery unavailable');
}
export function credentialResolver(env: CredentialEnv, base: ControllerAdapters['resolve']): ControllerAdapters['resolve'] {
  return async (actor, selectors) => {
    if (!env.ANSIBLE_CREDENTIAL_KEY) return base(actor, selectors);
    const job = await base(actor, { ...selectors, credentials: [] });
    if (!selectors.credentials.length) return job;
    configured(env);
    const pins: Pin[] = [];
    for (const id of selectors.credentials) {
      const row = await env.DB.prepare("SELECT s.id, s.ciphertext_sha256 AS digest FROM secret_versions s JOIN workspaces w ON w.id=s.workspace_id AND w.deleted_at IS NULL WHERE s.id=? AND s.workspace_id=? AND s.delivery='configure-credentials'").bind(id, selectors.workspace).first<{id:string; digest:string}>();
      if (!row || !/^[a-f0-9]{64}$/.test(row.digest ?? '')) throw new HttpError(422, 'A credential version is unavailable to this workspace');
      pins.push({ id, version: row.id, digest: row.digest });
    }
    return { ...job, credentials: pins };
  };
}
export async function credentialToken(env: CredentialEnv, launch: Launch, node: Node, runner: Runner): Promise<string> {
  configured(env);
  const a = node.attempt!;
  const key = await crypto.subtle.importKey('raw', encoder.encode(env.ANSIBLE_CREDENTIAL_KEY!), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = await crypto.subtle.sign('HMAC', key, encoder.encode(JSON.stringify(['ansible-credentials-v1', a.id, a.claim, launch.id, runner.id, runner.pool, runner.workspace])));
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}
function validPayload(value: unknown): value is { ansible_vault_auth: Record<string, {password:string}> } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (Object.keys(obj).some(k => k !== 'ansible_vault_auth') || !obj.ansible_vault_auth || typeof obj.ansible_vault_auth !== 'object' || Array.isArray(obj.ansible_vault_auth)) return false;
  return Object.keys(obj.ansible_vault_auth).length > 0 && Object.entries(obj.ansible_vault_auth).every(([name, fields]) => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(name) && !!fields && typeof fields === 'object' && !Array.isArray(fields) && Object.keys(fields).length === 1 && typeof (fields as {password?:unknown}).password === 'string' && !!(fields as {password:string}).password && !/[\r\n\0]/.test((fields as {password:string}).password));
}
// The final INSERT is the authorization check: all pins, the claim and the current lease
// must still match in the same D1 statement that records every delivered version.
export async function deliverCredentials(env: CredentialEnv, request: Request, attempt: string): Promise<Response> {
  configured(env);
  const row = await env.DB.prepare("SELECT l.state, c.runner, c.claim, c.node FROM ansible_claims c JOIN ansible_launches l ON l.id=c.launch_id WHERE c.attempt=?").bind(attempt).first<{state:string;runner:string;claim:string;node:string}>();
  if (!row) throw new HttpError(401, 'Authentication required');
  const launch = JSON.parse(row.state) as Launch, node = launch.nodes.find(n => n.id === row.node);
  if (!node?.attempt || !node.job || node.attempt.id !== attempt || node.attempt.runner !== row.runner || node.attempt.claim !== row.claim) throw new HttpError(401, 'Authentication required');
  const runner = { id: row.runner, workspace: launch.workspace, pool: node.job.pool };
  const expected = await credentialToken(env, launch, node, runner), supplied = request.headers.get('Authorization') ?? '';
  const candidate = supplied.startsWith('Bearer ') ? supplied.slice(7) : '';
  if (candidate.length !== expected.length || !timingSafeEqual(encoder.encode(candidate), encoder.encode(expected))) throw new HttpError(401, 'Authentication required');
  const pins = node.job.credentials as Pin[];
  if (node.status !== 'running' || node.attempt.expiresAt <= Date.now() || !pins.length || pins.some(p => !p.digest)) throw new HttpError(409, 'Attempt is not active');
  const vault: Record<string, {password:string}> = Object.create(null);
  const documents: {key:string; digest:string}[] = [];
  for (const pin of pins) {
    const key = launch.workspace + '/' + pin.version + '.json';
    const doc = await env.SECRET_DOCS!.get(key);
    if (!doc || doc.size > 48 * 1024) throw new HttpError(503, 'Bound secret version unavailable');
    const document = await doc.text();
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(document))), b => b.toString(16).padStart(2, '0')).join('');
    if (digest !== pin.digest) throw new HttpError(503, 'Bound secret version unavailable');
    documents.push({ key, digest });
    let response: Response;
    try { response = await env.BROKER!.fetch('https://broker/sops/decrypt', { method: 'POST', body: JSON.stringify({ document }), signal: AbortSignal.timeout(10_000) }); } catch { throw new HttpError(503, 'Bound secret resolution failed'); }
    if (!response.ok || !response.body) throw new HttpError(503, 'Bound secret resolution failed');
    const reader = response.body.getReader(); let size = 0, content = ''; const decoder = new TextDecoder('utf-8', { fatal: true });
    try { for (;;) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength; if (size > 65536) throw new Error(); content += decoder.decode(part.value, {stream:true}); } content += decoder.decode(); }
    catch { throw new HttpError(503, 'Bound secret resolution failed'); } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
    let payload: unknown; try { payload = JSON.parse(content); } catch { throw new HttpError(503, 'Invalid secret payload'); }
    if (!validPayload(payload)) throw new HttpError(503, 'Invalid secret payload');
    for (const [name, fields] of Object.entries(payload.ansible_vault_auth)) { if (Object.hasOwn(vault, name)) throw new HttpError(503, 'Duplicate vault credential'); vault[name] = fields; }
  }
  for (const item of documents) {
    const current = await env.SECRET_DOCS!.get(item.key);
    if (!current || current.size > 48 * 1024) throw new HttpError(503, 'Bound secret version unavailable');
    const bytes = await current.arrayBuffer();
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
    if (digest !== item.digest) throw new HttpError(503, 'Bound secret version unavailable');
  }
  const result = await env.DB.prepare(`INSERT INTO secret_delivery_audit (workspace_id,run_id,phase,attempt_nonce,fence,secret_version,delivery,ciphertext_sha256,accessed_at)
    SELECT l.workspace,l.id,'ansible',c.attempt,0,json_extract(p.value,'$.version'),'configure-credentials',json_extract(p.value,'$.digest'),unixepoch()
    FROM ansible_claims c JOIN ansible_launches l ON l.id=c.launch_id JOIN workspaces w ON w.id=l.workspace AND w.deleted_at IS NULL, json_each(l.state,'$.nodes') n, json_each(n.value,'$.job.credentials') p
    WHERE c.attempt=? AND c.runner=? AND c.claim=? AND l.id=? AND l.workspace=?
      AND json_extract(n.value,'$.id')=c.node AND json_extract(n.value,'$.status')='running'
      AND json_extract(n.value,'$.attempt.id')=c.attempt AND json_extract(n.value,'$.attempt.runner')=c.runner
      AND json_extract(n.value,'$.attempt.claim')=c.claim AND json_extract(n.value,'$.job.pool')=?
      AND json_extract(n.value,'$.attempt.expiresAt') > unixepoch('subsec')*1000
      AND json(json_extract(n.value,'$.job.credentials'))=json(?)
      AND NOT EXISTS (SELECT 1 FROM json_each(n.value,'$.job.credentials') required WHERE NOT EXISTS (
        SELECT 1 FROM secret_versions s WHERE s.id=json_extract(required.value,'$.version') AND s.workspace_id=l.workspace
          AND s.delivery='configure-credentials' AND s.ciphertext_sha256=json_extract(required.value,'$.digest')))
    RETURNING secret_version`).bind(attempt, row.runner, row.claim, launch.id, launch.workspace, runner.pool, JSON.stringify(pins)).all();
  if (result.results.length !== pins.length) throw new HttpError(409, 'Lease or credential changed before delivery');
  return Response.json({ ansible_vault_auth: vault }, { headers: { 'cache-control': 'no-store', 'x-terrapod-secret-delivery': 'configure-credentials' } });
}

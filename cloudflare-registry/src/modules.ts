import { HttpError, principal, downloadURL, stageBody, type RegistryEnv } from './core';

type Module = { id: string; namespace: string; name: string; provider: string; owner: string; labels: string; created_at: string };
type Version = { id: string; module_id: string; version: string; object_key: string; sha256: string; size: number; created_at: string };
type Actor = Awaited<ReturnType<typeof principal>>;
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'private, no-store' } });
const segment = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
function allowed(actor: Actor, module: Module, write = false): boolean {
  if (actor.role === 'admin') return true;
  const restrictions = actor.labels || {};
  const labels = JSON.parse(module.labels) as Record<string, string>;
  const matches = Object.entries(restrictions).every(([k, v]) => labels[k] === v);
  if (!matches) return false;
  return !write || (actor.role === 'write' && (module.owner === actor.id || Object.keys(restrictions).length > 0));
}
function moduleJSON(m: Module, versions: Version[], actor: Actor) {
  const canWrite = allowed(actor, m, true);
  return { id: m.id, type: 'registry-modules', attributes: { name: m.name, namespace: m.namespace, provider: m.provider,
    status: versions.length ? 'setup_complete' : 'pending', labels: JSON.parse(m.labels), 'owner-email': m.owner,
    source: 'upload', 'vcs-connection-id': null, 'vcs-repo-url': '', 'vcs-branch': '', 'vcs-tag-pattern': 'v*', 'vcs-last-tag': '', subdirectory: '', 'version-statuses': versions.map(v => ({ version: v.version, status: 'uploaded', 'vcs-commit-sha': '', 'vcs-tag': '', 'interface-error': null })),
    'created-at': m.created_at, 'updated-at': m.created_at,
    permissions: { 'can-update': actor.role === 'admin' || m.owner === actor.id, 'can-destroy': actor.role === 'admin' || m.owner === actor.id, 'can-create-version': canWrite } }, relationships: {} };
}
async function readJSON(req: Request): Promise<any> {
  try { return await req.json(); } catch { throw new HttpError(400, 'Invalid JSON'); }
}
async function getModule(env: RegistryEnv, name: string, provider: string, namespace = 'default'): Promise<Module | null> {
  return env.DB.prepare('SELECT * FROM registry_modules WHERE namespace = ? AND name = ? AND provider = ?').bind(namespace, name, provider).first<Module>();
}
// SemVer precedence ignores build metadata; release versions sort above prereleases.
function compareVersions(a: Version, b: Version): number {
  const parse = (v: string) => {
    const [coreAndPre] = v.split('+');
    const dash = coreAndPre.indexOf('-');
    const core = dash < 0 ? coreAndPre : coreAndPre.slice(0, dash);
    const pre = dash < 0 ? undefined : coreAndPre.slice(dash + 1);
    return { core: core.split('.').map(n => BigInt(n)), pre: pre?.split('.') };
  };
  const x = parse(a.version), y = parse(b.version);
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] > y.core[i] ? -1 : 1;
  if (!x.pre || !y.pre) return x.pre ? 1 : y.pre ? -1 : 0;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    if (x.pre[i] === undefined) return 1;
    if (y.pre[i] === undefined) return -1;
    if (x.pre[i] === y.pre[i]) continue;
    const xn = /^\d+$/.test(x.pre[i]), yn = /^\d+$/.test(y.pre[i]);
    if (xn && yn) return BigInt(x.pre[i]) > BigInt(y.pre[i]) ? -1 : 1;
    if (xn !== yn) return xn ? 1 : -1;
    return x.pre[i] > y.pre[i] ? -1 : 1;
  }
  return 0;
}
async function versions(env: RegistryEnv, id: string): Promise<Version[]> {
  const result = await env.DB.prepare('SELECT * FROM registry_module_versions WHERE module_id = ? ORDER BY created_at DESC').bind(id).all<Version>();
  return result.results.sort(compareVersions);
}
function requireModule(m: Module | null, actor: Actor, write = false): Module {
  if (!m || !allowed(actor, m, false)) throw new HttpError(404, 'Module not found');
  if (write && !allowed(actor, m, true)) throw new HttpError(403, 'Requires write permission on module');
  return m;
}

export async function moduleRoutes(request: Request, env: RegistryEnv): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  const cli = path.match(/^\/api\/(?:v2|tfe\/v2)\/registry\/modules\/([^/]+)\/([^/]+)\/([^/]+)\/(versions|([^/]+)\/download)$/);
  const management = path.match(/^\/api\/(?:v1|v2|terrapod\/v1)\/registry-modules(?:\/private\/default\/([^/]+)\/([^/]+)(?:\/versions\/([^/]+)\/upload)?)?$/);
  if (!cli && !management) return null;
  const actor = await principal(request, env, 'bearer');
  if (cli && request.method === 'GET') {
    const [, namespace, name, provider, action, version] = cli;
    if (![namespace, name, provider].every(s => segment.test(s))) throw new HttpError(404, 'Module not found');
    const m = requireModule(await getModule(env, name, provider, namespace), actor);
    if (action === 'versions') return json({ modules: [{ versions: (await versions(env, m.id)).map(v => ({ version: v.version })) }] });
    const v = await env.DB.prepare('SELECT * FROM registry_module_versions WHERE module_id = ? AND version = ?').bind(m.id, version).first<Version>();
    if (!v) throw new HttpError(404, 'Module version not found');
    return new Response(null, { status: 204, headers: {
      'X-Terraform-Get': await downloadURL(request, env, v.object_key),
      'Cache-Control': 'private, no-store',
    } });
  }
  if (!management) return null;
  const [, name, provider, version] = management;
  if (!name && request.method === 'POST') {
    if (actor.role === 'read') throw new HttpError(403, 'Requires write permission');
    const attrs = (await readJSON(request))?.data?.attributes;
    if (!attrs || !segment.test(attrs.name || '') || !segment.test(attrs.provider || '')) throw new HttpError(422, 'Invalid module name or provider');
    if (attrs['vcs-repo-url'] || attrs.vcs_repo_url || attrs['vcs-connection-id'] || attrs.vcs_connection_id || attrs.subdirectory) throw new HttpError(422, 'VCS modules are not supported');
    const labels = attrs.labels || {};
    if (typeof labels !== 'object' || Array.isArray(labels) || Object.entries(labels).some(([k, v]) => !k || typeof v !== 'string')) throw new HttpError(422, 'Invalid labels');
    if (Object.entries(actor.labels || {}).some(([k, v]) => labels[k] !== v)) throw new HttpError(403, 'Labels outside permitted scope');
    const m: Module = { id: `mod-${crypto.randomUUID()}`, namespace: 'default', name: attrs.name, provider: attrs.provider, owner: actor.id, labels: JSON.stringify(labels), created_at: new Date().toISOString() };
    const result = await env.DB.prepare('INSERT OR IGNORE INTO registry_modules (id, namespace, name, provider, owner, labels, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(m.id, m.namespace, m.name, m.provider, m.owner, m.labels, m.created_at).run();
    if (!result.meta.changes) throw new HttpError(409, 'Module already exists');
    return json({ data: moduleJSON(m, [], actor) }, 201);
  }
  if (!name && request.method === 'GET') {
    const rows = await env.DB.prepare('SELECT * FROM registry_modules ORDER BY name, provider').all<Module>();
    const data = await Promise.all(rows.results.filter(m => allowed(actor, m)).map(async m => moduleJSON(m, await versions(env, m.id), actor)));
    return json({ data, meta: { 'current-page': 1, 'total-count': data.length, 'total-pages': 1 } });
  }
  if (!name || !segment.test(name) || !segment.test(provider)) throw new HttpError(404, 'Module not found');
  const m = requireModule(await getModule(env, name, provider), actor, request.method === 'PUT');
  if (!version && request.method === 'GET') return json({ data: moduleJSON(m, await versions(env, m.id), actor) });
  if (version && request.method === 'PUT') {
    if (!versionPattern.test(version)) throw new HttpError(422, 'Invalid version');
    if (!request.body) throw new HttpError(400, 'Empty request body');
    if (await env.DB.prepare('SELECT id FROM registry_module_versions WHERE module_id = ? AND version = ?').bind(m.id, version).first()) throw new HttpError(409, 'Version already published');
    const key = `modules/${m.id}/${crypto.randomUUID()}.tar.gz`;
    const staged = await stageBody(request.body, env.ARTIFACTS, key, { maxBytes: 100 * 1024 * 1024 });
    if (!staged.size) { await env.ARTIFACTS.delete(key); throw new HttpError(400, 'Empty request body'); }
    const id = `modver-${crypto.randomUUID()}`;
    const created = new Date().toISOString();
    let inserted;
    try {
      inserted = await env.DB.prepare('INSERT OR IGNORE INTO registry_module_versions (id, module_id, version, object_key, sha256, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, m.id, version, key, staged.sha256, staged.size, created).run();
    } catch (error) {
      // The write may have committed even if D1 lost its response. Never remove
      // the candidate unless a subsequent read proves another publisher won.
      let winner: Version | null;
      try {
        winner = await env.DB.prepare('SELECT * FROM registry_module_versions WHERE module_id = ? AND version = ?').bind(m.id, version).first<Version>();
      } catch { throw error; }
      if (winner?.id === id && winner.object_key === key) {
        return json({ data: { id, type: 'registry-module-versions', attributes: { version, status: 'uploaded', 'created-at': created, 'interface-error': null } } });
      }
      if (winner && winner.object_key !== key) await env.ARTIFACTS.delete(key);
      throw error;
    }
    if (!inserted.meta.changes) {
      await env.ARTIFACTS.delete(key);
      throw new HttpError(409, 'Version already published');
    }
    return json({ data: { id, type: 'registry-module-versions', attributes: { version, status: 'uploaded', 'created-at': created, 'interface-error': null } } });
  }
  return null;
}

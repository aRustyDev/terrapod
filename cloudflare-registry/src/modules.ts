import { createHmac, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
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

// Validate gzip and tar incrementally: decompressed data and entry counts are
// bounded, and no archive entry may escape the extraction root or be a link.
async function validateModuleArchive(env: RegistryEnv, key: string): Promise<void> {
  const object = await env.ARTIFACTS.get(key);
  if (!object || !("body" in object)) throw new HttpError(503, 'Staged archive unavailable');
  const reader = object.body.pipeThrough(new DecompressionStream('gzip')).getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const block = new Uint8Array(512);
  let filled = 0, total = 0, remaining = 0, zeroBlocks = 0, entries = 0;
  let paxBytes: number[] | null = null, pendingPath: string | null = null, pendingPax = false;
  const fail = (): never => { throw new HttpError(400, 'Invalid or unsafe module archive'); };
  const field = (bytes: Uint8Array) => decoder.decode(bytes.subarray(0, bytes.indexOf(0) < 0 ? bytes.length : bytes.indexOf(0)));
  const number = (bytes: Uint8Array): number => {
    const text = field(bytes).trim();
    if (!/^[0-7]+$/.test(text)) return fail();
    const value = parseInt(text, 8);
    return Number.isSafeInteger(value) ? value : fail();
  };
  const safePath = (path: string, directory = false) => {
    if (!path || path.startsWith('/') || path.includes('\\') || /^[A-Za-z]:/.test(path)) fail();
    while (path.startsWith('./')) path = path.slice(2);
    if (path === '.' && directory) return;
    if (/^[A-Za-z]:/.test(path) || (!path && !directory) || path.split('/').some(p => p === '..' || p === '.')) fail();
  };
  const parsePax = (bytes: number[]) => {
    const data = new Uint8Array(bytes); let offset = 0;
    while (offset < data.length) {
      let space = offset;
      while (space < data.length && data[space] !== 32) space++;
      const lengthText = decoder.decode(data.subarray(offset, space));
      if (!/^[1-9][0-9]*$/.test(lengthText)) fail();
      const length = Number(lengthText), end = offset + length;
      if (!Number.isSafeInteger(length) || end > data.length || end <= space + 2 || data[end - 1] !== 10) fail();
      const record = decoder.decode(data.subarray(space + 1, end - 1));
      const equal = record.indexOf('='); if (equal < 1) fail();
      const name = record.slice(0, equal), value = record.slice(equal + 1);
      if (name === 'path') { if (pendingPath !== null) fail(); pendingPath = value; }
      else if (!['mtime', 'atime', 'ctime', 'uid', 'gid', 'uname', 'gname'].includes(name)) fail();
      offset = end;
    }
  };
  const consume = (b: Uint8Array) => {
    if (remaining) {
      if (paxBytes) paxBytes.push(...b.subarray(0, Math.min(remaining, 512)));
      remaining = Math.max(0, remaining - 512);
      if (!remaining && paxBytes) { parsePax(paxBytes); paxBytes = null; }
      return;
    }
    if (b.every(v => v === 0)) { zeroBlocks++; return; }
    if (zeroBlocks) fail();
    if (++entries > 100000) fail();
    const expected = number(b.subarray(148, 156));
    let checksum = 0; for (let i = 0; i < 512; i++) checksum += i >= 148 && i < 156 ? 32 : b[i];
    if (expected !== checksum) fail();
    const size = number(b.subarray(124, 136));
    const kind = b[156];
    const name = field(b.subarray(0, 100)), prefix = field(b.subarray(345, 500));
    const path = prefix ? `${prefix}/${name}` : name;
    if (kind === 120) {
      if (pendingPax || size > 65536 || size === 0) fail();
      safePath(path); pendingPax = true; paxBytes = [];
    } else {
      if (kind !== 0 && kind !== 48 && kind !== 53) fail();
      if (kind === 53 && size !== 0) fail();
      safePath(pendingPath ?? path, kind === 53); pendingPath = null; pendingPax = false;
    }
    remaining = size;
  };
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      total += value.byteLength; if (total > 512 * 1024 * 1024) fail();
      let at = 0;
      while (at < value.length) {
        const n = Math.min(512 - filled, value.length - at); block.set(value.subarray(at, at + n), filled); filled += n; at += n;
        if (filled === 512) { consume(block); filled = 0; }
      }
    }
    if (filled || remaining || paxBytes || pendingPax || zeroBlocks < 2) fail();
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'Invalid or unsafe module archive');
  } finally { reader.releaseLock(); }
}

type Upload = { id: string; module_id: string; version: string; expires: number; created_at: string };
function receiptSignature(env: RegistryEnv, id: string, expires: number): string {
  if (!/^[a-f0-9]{64}$/.test(env.GRANT_KEY ?? '')) throw new HttpError(503, 'Upload grants unavailable');
  return createHmac('sha256', Buffer.from(env.GRANT_KEY, 'hex')).update(`module-upload-v1\n${id}\n${expires}`).digest('hex');
}
async function publishModule(request: Request, env: RegistryEnv, m: Module, version: string): Promise<Response> {
  if (!versionPattern.test(version)) throw new HttpError(422, 'Invalid version');
  if (!request.body) throw new HttpError(400, 'Empty request body');
  if (await env.DB.prepare('SELECT id FROM registry_module_versions WHERE module_id = ? AND version = ?').bind(m.id, version).first()) throw new HttpError(409, 'Version already published');
  const key = `modules/${m.id}/${crypto.randomUUID()}.tar.gz`;
  const staged = await stageBody(request.body, env.ARTIFACTS, key, { maxBytes: 100 * 1024 * 1024 });
  if (!staged.size) { await env.ARTIFACTS.delete(key); throw new HttpError(400, 'Empty request body'); }
  try { await validateModuleArchive(env, key); } catch (error) { await env.ARTIFACTS.delete(key); throw error; }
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

export async function moduleRoutes(request: Request, env: RegistryEnv): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  const cli = path.match(/^\/api\/(?:v2|tfe\/v2)\/registry\/modules\/([^/]+)\/([^/]+)\/([^/]+)\/(versions|([^/]+)\/download)$/);
  const management = path.match(/^\/api\/(?:v1|v2|terrapod\/v1)\/registry-modules(?:\/private\/default\/([^/]+)\/([^/]+)(?:\/(versions)|\/versions\/([^/]+)\/upload)?)?$/);
  const receipt = path.match(/^\/module-uploads\/(modup-[a-f0-9-]{36})$/);
  if (!cli && !management && !receipt) return null;
  if (receipt) {
    if (request.method !== 'PUT') return null;
    const params = new URL(request.url).searchParams, expiresText = params.get('expires') ?? '', signature = params.get('signature') ?? '';
    if (!/^\d{10}$/.test(expiresText) || !/^[a-f0-9]{64}$/.test(signature)) throw new HttpError(404, 'Upload not found');
    const expires = Number(expiresText), actual = Buffer.from(signature, 'hex'), expected = Buffer.from(receiptSignature(env, receipt[1], expires), 'hex');
    if (expires <= Math.floor(Date.now() / 1000) || !timingSafeEqual(actual, expected)) throw new HttpError(404, 'Upload not found');
    const upload = await env.DB.prepare('SELECT * FROM registry_module_uploads WHERE id = ? AND expires = ?').bind(receipt[1], expires).first<Upload>();
    if (!upload) throw new HttpError(404, 'Upload not found');
    const module = await env.DB.prepare('SELECT * FROM registry_modules WHERE id = ?').bind(upload.module_id).first<Module>();
    if (!module) throw new HttpError(404, 'Module not found');
    return publishModule(request, env, module, upload.version);
  }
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
  const [, name, provider, createVersion, version] = management;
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
  const m = requireModule(await getModule(env, name, provider), actor, request.method === 'PUT' || !!createVersion);
  if (createVersion && request.method === 'POST') {
    const version = (await readJSON(request))?.data?.attributes?.version;
    if (typeof version !== 'string' || !versionPattern.test(version)) throw new HttpError(422, 'Invalid version');
    if (await env.DB.prepare('SELECT id FROM registry_module_versions WHERE module_id = ? AND version = ?').bind(m.id, version).first()) throw new HttpError(409, 'Version already exists');
    const id = `modup-${crypto.randomUUID()}`, created = new Date().toISOString(), expires = Math.floor(Date.now() / 1000) + 3600;
    const signature = receiptSignature(env, id, expires);
    const result = await env.DB.prepare('INSERT INTO registry_module_uploads (id, module_id, version, expires, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(module_id, version) DO UPDATE SET id = excluded.id, expires = excluded.expires, created_at = excluded.created_at WHERE registry_module_uploads.expires <= ? AND NOT EXISTS (SELECT 1 FROM registry_module_versions WHERE module_id = excluded.module_id AND version = excluded.version)').bind(id, m.id, version, expires, created, Math.floor(Date.now() / 1000)).run();
    if (!result.meta.changes) throw new HttpError(409, 'Version already exists');
    const url = new URL(`/module-uploads/${id}`, request.url);
    url.searchParams.set('expires', String(expires)); url.searchParams.set('signature', signature);
    return json({ data: { id, type: 'registry-module-versions', attributes: { version, status: 'pending', 'created-at': created }, links: { upload: url.toString() } } }, 201);
  }
  if (!createVersion && !version && request.method === 'GET') return json({ data: moduleJSON(m, await versions(env, m.id), actor) });
  if (version && request.method === 'PUT') {
    return publishModule(request, env, m, version);
  }
  return null;
}

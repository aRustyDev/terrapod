import { createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { HttpError, principal, sealed, upstreamFetch, stageBody, downloadURL, type RegistryEnv } from './core';

type Ecosystem = 'pypi' | 'npm';
type FileRow = { filename: string; object_key: string; digest: string };
type Document = Record<string, any>;
const maxIndex = 8 * 1024 * 1024;
const validPart = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,213}$/;
const npmName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const esc = (value: string) => value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const normalise = (name: string) => name.toLowerCase().replace(/[-_.]+/g, '-');
async function getFiles(env: RegistryEnv, ecosystem: Ecosystem, name: string): Promise<FileRow[]> {
  return (await env.DB.prepare('SELECT filename, object_key, digest FROM package_files WHERE ecosystem = ? AND name = ?').bind(ecosystem, name).all<FileRow>()).results;
}
async function document(env: RegistryEnv, ecosystem: Ecosystem, name: string): Promise<Document> {
  const row = await env.DB.prepare('SELECT document FROM package_indexes WHERE ecosystem = ? AND name = ?').bind(ecosystem, name).first<{ document: string }>();
  if (sealed(env)) {
    if (!row) throw new HttpError(404, 'Package is not cached and the registry is sealed');
    return JSON.parse(row.document);
  }
  const url = ecosystem === 'pypi' ? `https://pypi.org/simple/${encodeURIComponent(name)}/` : `https://registry.npmjs.org/${encodeURIComponent(name)}`;
  const response = await upstreamFetch(env, new URL(url), { headers: { Accept: ecosystem === 'pypi' ? 'application/vnd.pypi.simple.v1+json' : 'application/json' } });
  if (!response.ok) throw new HttpError(response.status === 404 ? 404 : 502, 'Package index unavailable');
  if (Number(response.headers.get('content-length') || 0) > maxIndex) throw new HttpError(502, 'Package index too large');
  const reader = response.body?.getReader();
  let text = '', size = 0;
  const decoder = new TextDecoder();
  try {
    while (reader) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > maxIndex) throw new HttpError(502, 'Package index too large'); text += decoder.decode(value, { stream: true }); }
    text += decoder.decode();
  } catch (e) { await reader?.cancel(); throw e; } finally { reader?.releaseLock(); }
  let parsed: Document;
  try { parsed = JSON.parse(text); } catch { throw new HttpError(502, 'Invalid package index'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || (ecosystem === 'pypi' ? !Array.isArray(parsed.files) : !parsed.versions || typeof parsed.versions !== 'object')) throw new HttpError(502, 'Invalid package index');
  await env.DB.prepare('INSERT INTO package_indexes (ecosystem, name, document) VALUES (?, ?, ?) ON CONFLICT(ecosystem, name) DO UPDATE SET document = excluded.document').bind(ecosystem, name, text).run();
  return parsed;
}
function pypiEntry(doc: Document, filename: string): Document | undefined {
  return doc.files.find((f: any) => f && f.filename === filename && typeof f.url === 'string' && typeof f.hashes?.sha256 === 'string' && /^[a-fA-F0-9]{64}$/.test(f.hashes.sha256));
}
function npmEntries(doc: Document): Array<[string, Document, string]> {
  return Object.entries(doc.versions || {}).flatMap(([version, entry]: [string, any]) => {
    if (!entry?.dist || typeof entry.dist.tarball !== 'string') return [];
    try { const filename = new URL(entry.dist.tarball).pathname.split('/').pop() || ''; return validPart.test(filename) ? [[version, entry, filename] as [string, Document, string]] : []; } catch { return []; }
  });
}
function npmDigest(entry: Document): { algorithm: string; value: string } | null {
  const integrity = typeof entry.dist.integrity === 'string' ? entry.dist.integrity.split(/\s+/).find((s: string) => /^sha512-[A-Za-z0-9+/]+={0,2}$/.test(s)) : null;
  if (integrity) return { algorithm: 'sha512', value: Buffer.from(integrity.slice(7), 'base64').toString('hex') };
  const shasum = entry.dist.shasum;
  if (typeof shasum === 'string' && /^[a-fA-F0-9]{40}$/.test(shasum)) return { algorithm: 'sha1', value: shasum.toLowerCase() };
  return null;
}
async function artifact(request: Request, env: RegistryEnv, ecosystem: Ecosystem, name: string, filename: string): Promise<Response> {
  const cached = await env.DB.prepare('SELECT filename, object_key, digest FROM package_files WHERE ecosystem = ? AND name = ? AND filename = ?').bind(ecosystem, name, filename).first<FileRow>();
  if (cached && await env.ARTIFACTS.head(cached.object_key)) return Response.redirect(await downloadURL(request, env, cached.object_key), 302);
  if (sealed(env)) throw new HttpError(404, 'Package file is not cached and the registry is sealed');
  const doc = await document(env, ecosystem, name);
  const entry = ecosystem === 'pypi' ? pypiEntry(doc, filename) : npmEntries(doc).find(e => e[2] === filename)?.[1];
  if (!entry) throw new HttpError(404, 'Package file not found');
  const digest = ecosystem === 'pypi' ? { algorithm: 'sha256', value: entry.hashes.sha256.toLowerCase() } : npmDigest(entry);
  if (!digest) throw new HttpError(502, 'Package file has no supported digest');
  let url: URL;
  try { url = new URL(ecosystem === 'pypi' ? entry.url : entry.dist.tarball); } catch { throw new HttpError(502, 'Invalid package file URL'); }
  const upstream = await upstreamFetch(env, url);
  if (!upstream.ok || !upstream.body) throw new HttpError(upstream.status === 404 ? 404 : 502, 'Package file unavailable');
  const key = `packages/${ecosystem}/${crypto.randomUUID()}`;
  const hash = createHash(digest.algorithm);
  const stream = upstream.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, controller) { hash.update(chunk); controller.enqueue(chunk); } }));
  await stageBody(stream, env.ARTIFACTS, key, { maxBytes: 512 * 1024 * 1024, contentType: 'application/octet-stream' });
  if (hash.digest('hex') !== digest.value) { await env.ARTIFACTS.delete(key); throw new HttpError(502, 'Package digest mismatch'); }
  try {
    await env.DB.prepare('INSERT INTO package_files (ecosystem, name, filename, object_key, digest) VALUES (?, ?, ?, ?, ?) ON CONFLICT(ecosystem, name, filename) DO UPDATE SET object_key = excluded.object_key, digest = excluded.digest').bind(ecosystem, name, filename, key, `${digest.algorithm}:${digest.value}`).run();
  } catch (e) { throw e; } // D1 may have committed; retain the private object.
  return Response.redirect(await downloadURL(request, env, key), 302);
}
export async function packageRoutes(request: Request, env: RegistryEnv): Promise<Response | null> {
  const url = new URL(request.url);
  const match = /^\/api\/(?:v1|v2|terrapod\/v1)\/package-cache\/(pypi|npm)\/(.+)$/.exec(url.pathname);
  if (!match || request.method !== 'GET') return null;
  await principal(request, env, 'either');
  const ecosystem = match[1] as Ecosystem;
  let tail: string;
  try { tail = decodeURIComponent(match[2]); } catch { throw new HttpError(400, 'Invalid package path'); }
  let name: string, filename: string | undefined;
  if (ecosystem === 'pypi') {
    const parts = /^simple\/([^/]+)\/(?:([^/]+))?$/.exec(tail);
    if (!parts || !validPart.test(parts[1])) throw new HttpError(404, 'Package not found');
    name = normalise(parts[1]); filename = parts[2];
  } else {
    const parts = /^(.+?)\/-\/([^/]+)$/.exec(tail);
    name = parts ? parts[1] : tail; filename = parts?.[2];
    if (!npmName.test(name)) throw new HttpError(404, 'Package not found');
  }
  if (filename) {
    if (!validPart.test(filename)) throw new HttpError(404, 'Package file not found');
    return artifact(request, env, ecosystem, name, filename);
  }
  const doc = await document(env, ecosystem, name);
  const files = await getFiles(env, ecosystem, name);
  const available = new Set((await Promise.all(files.map(async f => await env.ARTIFACTS.head(f.object_key) ? f.filename : null))).filter(Boolean));
  const base = `${url.origin}${url.pathname.replace(/\/$/, '')}`;
  if (ecosystem === 'pypi') {
    const entries = doc.files.filter((f: any) => f && validPart.test(f.filename || '') && pypiEntry(doc, f.filename) && (!sealed(env) || available.has(f.filename))).map((f: Document) => {
      const { 'core-metadata': _, 'dist-info-metadata': __, ...safe } = f;
      return { ...safe, url: `${base}/${encodeURIComponent(f.filename)}` };
    });
    if (sealed(env) && !entries.length) throw new HttpError(404, 'Package is not cached and the registry is sealed');
    const result = { ...doc, name, files: entries };
    if ((request.headers.get('accept') || '').includes('text/html')) {
      const body = entries.map((f: Document) => `<a href="${esc(f.url)}#sha256=${esc(f.hashes.sha256)}"${typeof f['requires-python'] === 'string' ? ` data-requires-python="${esc(f['requires-python'])}"` : ''}${f.yanked ? ` data-yanked="${esc(typeof f.yanked === 'string' ? f.yanked : '')}"` : ''}>${esc(f.filename)}</a><br/>`).join('\n');
      return new Response(`<!DOCTYPE html><html><body>${body}</body></html>`, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
    return Response.json(result, { headers: { 'Content-Type': 'application/vnd.pypi.simple.v1+json' } });
  }
  const rewritten: Document = {};
  for (const [version, entry, file] of npmEntries(doc)) {
    if (!npmDigest(entry) || (sealed(env) && !available.has(file))) continue;
    rewritten[version] = { ...entry, dist: { ...entry.dist, tarball: `${base}/-/${encodeURIComponent(file)}` } };
  }
  if (sealed(env) && !Object.keys(rewritten).length) throw new HttpError(404, 'Package is not cached and the registry is sealed');
  const tags = Object.fromEntries(Object.entries(doc['dist-tags'] || {}).filter(([, version]) => typeof version === 'string' && version in rewritten));
  if (!tags.latest && Object.keys(rewritten).length) tags.latest = Object.keys(rewritten).sort().at(-1)!;
  return Response.json({ ...doc, versions: rewritten, 'dist-tags': tags });
}

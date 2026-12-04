import { verifyNpmProvenance, verifyPypiProvenance, parsePypiDistribution, type Provenance } from './provenance';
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
async function getFiles(env: RegistryEnv, ecosystem: Ecosystem | 'go' | 'nuget', name: string): Promise<FileRow[]> {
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
  const tokens = typeof entry.dist.integrity === 'string' ? entry.dist.integrity.split(/\s+/) as string[] : [];
  for (const algorithm of ['sha512', 'sha384', 'sha256']) {
    for (const token of tokens) {
      if (!token.startsWith(`${algorithm}-`)) continue;
      const encoded = token.slice(7);
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) continue;
      const digest = Buffer.from(encoded, 'base64');
      if (digest.length === Number(algorithm.slice(3)) / 8) return { algorithm, value: digest.toString('hex') };
    }
  }
  const shasum = entry.dist.shasum;
  if (typeof shasum === 'string' && /^[a-fA-F0-9]{40}$/.test(shasum)) return { algorithm: 'sha1', value: shasum.toLowerCase() };
  return null;
}
async function artifact(request: Request, env: RegistryEnv, ecosystem: Ecosystem, name: string, filename: string): Promise<Response> {
  const cached = await env.DB.prepare('SELECT filename, object_key, digest FROM package_files WHERE ecosystem = ? AND name = ? AND filename = ?').bind(ecosystem, name, filename).first<FileRow>();
  if (cached && await env.ARTIFACTS.head(cached.object_key)) return Response.redirect(await downloadURL(request, env, cached.object_key), 302);
  if (sealed(env)) throw new HttpError(404, 'Package file is not cached and the registry is sealed');
  const doc = await document(env, ecosystem, name);
  const npmMatch = ecosystem === 'npm' ? npmEntries(doc).find(e => e[2] === filename) : undefined;
  const entry = ecosystem === 'pypi' ? pypiEntry(doc, filename) : npmMatch?.[1];
  if (!entry) throw new HttpError(404, 'Package file not found');
  const coordinates = ecosystem === 'pypi' ? parsePypiDistribution(filename) : null;
  if (ecosystem === 'pypi' && !coordinates) {
    // Legacy archives have no supported PEP 740 filename model here. Retain
    // digest-only admission only when no attestation is advertised.
    const legacy = /^(.+?)-[0-9][A-Za-z0-9_.+]*(?:-[A-Za-z0-9_.-]+)?\.(?:zip|egg)$/i.exec(filename);
    if (!legacy || normalise(legacy[1]) !== name || entry.provenance != null) throw new HttpError(502, 'Unsupported PyPI distribution or provenance');
  } else if (ecosystem === 'pypi' && coordinates!.project !== name) throw new HttpError(502, 'PyPI distribution does not match project');
  const digest = ecosystem === 'pypi' ? { algorithm: 'sha256', value: entry.hashes.sha256.toLowerCase() } : npmDigest(entry);
  if (!digest) throw new HttpError(502, 'Package file has no supported digest');
  if (npmMatch && digest.algorithm === 'sha1' && entry.dist.signatures?.length) {
    throw new HttpError(502, 'Signed npm package requires a supported integrity digest');
  }
  let url: URL;
  try { url = new URL(ecosystem === 'pypi' ? entry.url : entry.dist.tarball); } catch { throw new HttpError(502, 'Invalid package file URL'); }
  const upstream = await upstreamFetch(env, url);
  if (!upstream.ok || !upstream.body) throw new HttpError(upstream.status === 404 ? 404 : 502, 'Package file unavailable');
  const key = `packages/${ecosystem}/${crypto.randomUUID()}`;
  const hash = createHash(digest.algorithm);
  const stream = upstream.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, controller) { hash.update(chunk); controller.enqueue(chunk); } }));
  await stageBody(stream, env.ARTIFACTS, key, { maxBytes: 512 * 1024 * 1024, contentType: 'application/octet-stream' });
  if (hash.digest('hex') !== digest.value) { await env.ARTIFACTS.delete(key); throw new HttpError(502, 'Package digest mismatch'); }
  const provenanceVersion = npmMatch?.[0] ?? coordinates?.version ?? '';
  let provenance: Provenance;
  try {
    provenance = npmMatch ? await verifyNpmProvenance(env, name, provenanceVersion, entry) : coordinates ? await verifyPypiProvenance(env, coordinates, digest.value, entry.provenance) : { status: 'absent' };
  } catch (error) { await env.ARTIFACTS.delete(key); throw error; }
  await env.DB.prepare('INSERT INTO package_provenance (object_key, ecosystem, name, version, status, predicate, mechanism, checked_at, identity, issuer) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(key, ecosystem, name, provenanceVersion, provenance.status, provenance.predicate ?? null, provenance.mechanism ?? null, new Date().toISOString(), provenance.identity ?? null, provenance.issuer ?? null).run();
  try {
    await env.DB.prepare('INSERT INTO package_files (ecosystem, name, filename, object_key, digest) VALUES (?, ?, ?, ?, ?) ON CONFLICT(ecosystem, name, filename) DO UPDATE SET object_key = excluded.object_key, digest = excluded.digest').bind(ecosystem, name, filename, key, `${digest.algorithm}:${digest.value}`).run();
  } catch (e) { throw e; } // D1 may have committed; retain the private object.
  return Response.redirect(await downloadURL(request, env, key), 302);
}
export async function packageRoutes(request: Request, env: RegistryEnv): Promise<Response | null> {
  const url = new URL(request.url);
  const match = /^\/api\/(?:v1|v2|terrapod\/v1)\/package-cache\/(pypi|npm|go|nuget)\/(.+)$/.exec(url.pathname);
  if (!match || request.method !== 'GET') return null;
  try { await principal(request, env, 'either'); }
  catch (error) {
    if (!(error instanceof HttpError) || error.status !== 401 || match[1] !== 'nuget') throw error;
    return Response.json({ detail: 'Authentication required' }, { status: 401,
      headers: { 'WWW-Authenticate': 'Basic realm="TerraPod NuGet"', 'Cache-Control': 'private, no-store' } });
  }
  if (match[1] === 'go' || match[1] === 'nuget') return extendedRoutes(request, env, match[1], match[2]);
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
      const { 'core-metadata': _, 'dist-info-metadata': __, provenance: ___, ...safe } = f;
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

async function bounded(response: Response): Promise<string> {
  if (!response.ok) throw new HttpError(response.status === 404 ? 404 : 502, 'Upstream document unavailable');
  const reader = response.body?.getReader(), decoder = new TextDecoder();
  let text = '', size = 0;
  try {
    while (reader) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > maxIndex) throw new HttpError(502, 'Document too large'); text += decoder.decode(value, { stream: true }); }
    return text + decoder.decode();
  } catch (e) { await reader?.cancel(); throw e; } finally { reader?.releaseLock(); }
}
async function cachedDocument(env: RegistryEnv, eco: string, name: string, url: URL): Promise<string> {
  if (sealed(env)) {
    const row = await env.DB.prepare('SELECT document FROM package_indexes WHERE ecosystem = ? AND name = ?').bind(eco, name).first<{ document: string }>();
    if (!row) throw new HttpError(404, 'Document is not cached and registry is sealed');
    return row.document;
  }
  const text = await bounded(await upstreamFetch(env, url));
  await env.DB.prepare('INSERT INTO package_indexes (ecosystem, name, document) VALUES (?, ?, ?) ON CONFLICT(ecosystem, name) DO UPDATE SET document = excluded.document').bind(eco, name, text).run();
  return text;
}
async function checksumDocument(env: RegistryEnv, name: string): Promise<Uint8Array> {
  if (sealed(env)) {
    const row = await env.DB.prepare('SELECT document FROM package_indexes WHERE ecosystem = ? AND name = ?').bind('go-sumdb', name).first<{ document: string }>();
    if (!row) throw new HttpError(404, 'Checksum document is not cached and registry is sealed');
    return Buffer.from(row.document, 'base64');
  }
  const response = await upstreamFetch(env, new URL(`https://sum.golang.org/${name}`));
  if (!response.ok) throw new HttpError(response.status === 404 ? 404 : 502, 'Checksum document unavailable');
  const reader = response.body?.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  try { while (reader) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > maxIndex) throw new HttpError(502, 'Checksum document too large'); chunks.push(value); } }
  catch (e) { await reader?.cancel(); throw e; } finally { reader?.releaseLock(); }
  const bytes = Buffer.concat(chunks);
  await env.DB.prepare('INSERT INTO package_indexes (ecosystem, name, document) VALUES (?, ?, ?) ON CONFLICT(ecosystem, name) DO UPDATE SET document = excluded.document').bind('go-sumdb', name, bytes.toString('base64')).run();
  return bytes;
}
async function extendedFile(request: Request, env: RegistryEnv, eco: string, name: string, filename: string, url: URL, digest?: { algorithm: string; value: string }): Promise<Response> {
  const row = await env.DB.prepare('SELECT filename, object_key, digest FROM package_files WHERE ecosystem = ? AND name = ? AND filename = ?').bind(eco, name, filename).first<FileRow>();
  if (row && await env.ARTIFACTS.head(row.object_key)) return Response.redirect(await downloadURL(request, env, row.object_key), 302);
  if (sealed(env)) throw new HttpError(404, 'Package file is not cached and registry is sealed');
  const response = await upstreamFetch(env, url);
  if (!response.ok || !response.body) throw new HttpError(response.status === 404 ? 404 : 502, 'Package file unavailable');
  const key = `packages/${eco}/${crypto.randomUUID()}`;
  const hash = digest && createHash(digest.algorithm);
  const stream = hash ? response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, controller) { hash.update(chunk); controller.enqueue(chunk); } })) : response.body;
  await stageBody(stream, env.ARTIFACTS, key, { maxBytes: 512 * 1024 * 1024, contentType: 'application/octet-stream' });
  if (hash && hash.digest('hex') !== digest!.value) { await env.ARTIFACTS.delete(key); throw new HttpError(502, 'Package digest mismatch'); }
  // Go proxy publishes no file digest; Go clients verify against go.sum or sumdb.
  await env.DB.prepare('INSERT INTO package_files (ecosystem, name, filename, object_key, digest) VALUES (?, ?, ?, ?, ?) ON CONFLICT(ecosystem, name, filename) DO UPDATE SET object_key = excluded.object_key, digest = excluded.digest').bind(eco, name, filename, key, digest ? `${digest.algorithm}:${digest.value}` : 'go-client-sumdb').run();
  return Response.redirect(await downloadURL(request, env, key), 302);
}
async function extendedRoutes(request: Request, env: RegistryEnv, eco: 'go' | 'nuget', path: string): Promise<Response> {
  let decoded: string;
  try { decoded = decodeURIComponent(path); } catch { throw new HttpError(400, 'Invalid package path'); }
  if (eco === 'go') {
    if (decoded === 'sumdb/sum.golang.org/supported') return new Response('');
    if (decoded.startsWith('sumdb/')) {
      const m = /^sumdb\/sum\.golang\.org\/((?:lookup|tile)\/[A-Za-z0-9!._~+@\/-]+)$/.exec(decoded);
      if (!m || m[1].split('/').some(p => !p || p === '.' || p === '..')) throw new HttpError(404, 'Checksum document not found');
      return new Response(new Uint8Array(await checksumDocument(env, m[1])), { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    const m = /^(.+)\/(@latest|@v\/list|@v\/(v[A-Za-z0-9._+-]+)\.(info|mod|zip))$/.exec(decoded);
    if (!m || !/^[A-Za-z0-9!._~/-]+$/.test(m[1]) || m[1].split('/').some(p => !p || p === '.' || p === '..')) throw new HttpError(404, 'Go module not found');
    const [, name, target] = m, upstream = new URL(`https://proxy.golang.org/${name}/${target}`);
    if (target === '@latest' || target === '@v/list') {
      let body = await cachedDocument(env, 'go', `${name}/${target}`, upstream);
      if (sealed(env)) {
        const files = await getFiles(env, 'go', name);
        const available = new Set((await Promise.all(files.map(async file =>
          await env.ARTIFACTS.head(file.object_key) ? file.filename : null))).filter(Boolean));
        const complete = (version: string) => ['info', 'mod', 'zip'].every(extension => available.has(`${version}.${extension}`));
        if (target === '@latest') {
          const latest = JSON.parse(body).Version;
          if (typeof latest !== 'string' || !complete(latest)) throw new HttpError(404, 'Latest Go module is not cached and registry is sealed');
        } else {
          const versions = body.split(/\r?\n/).filter(version => version && complete(version));
          body = versions.length ? `${versions.join('\n')}\n` : '';
        }
      }
      return new Response(body, { headers: { 'Content-Type': target === '@latest' ? 'application/json' : 'text/plain; charset=utf-8' } });
    }
    return extendedFile(request, env, 'go', name, target.slice(3), upstream);
  }
  const requestURL = new URL(request.url);
  if (decoded === 'index.json') return Response.json({ version: '3.0.0', resources: [{ '@id': `${requestURL.origin}${requestURL.pathname.replace(/\/index\.json$/, '')}/flat/`, '@type': 'PackageBaseAddress/3.0.0', comment: 'Base URL of where NuGet packages are stored.' }] });
  const m = /^flat\/([A-Za-z0-9._-]+)\/(index\.json|([0-9][A-Za-z0-9.+-]*)\/([^/]+))$/.exec(decoded);
  if (!m || m[1].includes('..')) throw new HttpError(404, 'NuGet package not found');
  const id = m[1].toLowerCase();
  if (m[2] === 'index.json') {
    const text = await cachedDocument(env, 'nuget', id, new URL(`https://api.nuget.org/v3-flatcontainer/${id}/index.json`));
    if (!sealed(env)) return new Response(text, { headers: { 'Content-Type': 'application/json' } });
    let versions: string[];
    try { versions = JSON.parse(text).versions; if (!Array.isArray(versions)) throw new Error(); } catch { throw new HttpError(502, 'Invalid NuGet versions'); }
    const files = await getFiles(env, 'nuget', id);
    const available = new Set((await Promise.all(files.map(async f => await env.ARTIFACTS.head(f.object_key) ? f.filename : null))).filter(Boolean));
    return Response.json({ versions: versions.filter(v => typeof v === 'string' && available.has(`${id}.${v.toLowerCase()}.nupkg`)) });
  }
  const version = m[3].toLowerCase(), filename = `${id}.${version}.nupkg`;
  if (m[4].toLowerCase() !== filename) throw new HttpError(404, 'NuGet package not found');
  const cached = await env.DB.prepare('SELECT filename, object_key, digest FROM package_files WHERE ecosystem = ? AND name = ? AND filename = ?').bind('nuget', id, filename).first<FileRow>();
  if (cached && await env.ARTIFACTS.head(cached.object_key)) return Response.redirect(await downloadURL(request, env, cached.object_key), 302);
  if (sealed(env)) throw new HttpError(404, 'Package file is not cached and registry is sealed');
  let entry = JSON.parse(await bounded(await upstreamFetch(env, new URL(`https://api.nuget.org/v3/registration5-gz-semver2/${id}/${version}.json`)))).catalogEntry;
  if (typeof entry === 'string') entry = JSON.parse(await bounded(await upstreamFetch(env, new URL(entry))));
  const algorithm = String(entry?.packageHashAlgorithm || '').toLowerCase().replace('-', ''), encoded = entry?.packageHash;
  if (!['sha256', 'sha512'].includes(algorithm) || typeof encoded !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new HttpError(502, 'NuGet package has no supported digest');
  const value = Buffer.from(encoded, 'base64').toString('hex');
  if (value.length !== (algorithm === 'sha512' ? 128 : 64)) throw new HttpError(502, 'Invalid NuGet digest');
  return extendedFile(request, env, 'nuget', id, filename, new URL(`https://api.nuget.org/v3-flatcontainer/${id}/${version}/${filename}`), { algorithm, value });
}

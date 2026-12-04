import { createHash } from 'node:crypto';
import { UpstreamResponseError, rejectUpstream } from './oci-diagnostics';
import { principal, stageBody, downloadURL, sealed, type RegistryEnv } from './core';
import { mirrorAttestor, eligibleMirrorManifest, tagEvidenceGuard } from './oci-attestation';
import { ociUpstream } from './oci-upstream';

const API = { 'Docker-Distribution-API-Version': 'registry/2.0' };
const component = '[a-z0-9]+(?:(?:\\.|_|__|-+)[a-z0-9]+)*';
const repoRE = new RegExp(`^${component}(?:/${component})*$`);
const digestRE = /^sha256:[0-9a-f]{64}$/;
const tagRE = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$/;
const MAX_CHUNK = 512 * 1024 * 1024;
const MAX_MANIFEST = 4 * 1024 * 1024;

type Row = Record<string, any>;
class OCIError extends Error { constructor(public status: number, public code: string, message: string) { super(message); } }
function fail(status: number, code: string, message: string): never { throw new OCIError(status, code, message); }
function response(status: number, headers: Record<string, string> = {}, body: BodyInit | null = null): Response {
  return new Response(body, { status, headers: { ...API, ...headers } });
}
function json(status: number, data: unknown, headers: Record<string, string> = {}): Response {
  return response(status, { 'Content-Type': 'application/json', ...headers }, JSON.stringify(data));
}
function location(name: string, id: string) { return `/v2/${name}/blobs/uploads/${id}`; }
function uploadHeaders(name: string, id: string, offset: number) {
  return { Location: location(name, id), 'Docker-Upload-UUID': id, Range: `0-${Math.max(0, offset - 1)}` };
}
function checkRange(request: Request, offset: number) {
  const raw = request.headers.get('content-range');
  if (!raw) return;
  const m = /^(?:bytes\s+)?(\d+)-(\d+)$/.exec(raw);
  if (!m || Number(m[1]) !== offset || Number(m[2]) < Number(m[1])) fail(416, 'BLOB_UPLOAD_INVALID', `chunk does not begin at the expected offset ${offset}`);
}
async function first(env: RegistryEnv, sql: string, ...args: unknown[]): Promise<Row | null> {
  return await env.DB.prepare(sql).bind(...args).first() as Row | null;
}
async function all(env: RegistryEnv, sql: string, ...args: unknown[]): Promise<Row[]> {
  return (await env.DB.prepare(sql).bind(...args).all()).results as Row[];
}
function changes(result: any): number { return Number(result.meta?.changes ?? 0); }
function checkDigest(digest: string) { if (!digestRE.test(digest)) fail(400, 'DIGEST_INVALID', 'invalid or unsupported digest'); }
async function session(env: RegistryEnv, name: string, id: string): Promise<Row> {
  const row = await first(env, 'SELECT * FROM oci_uploads WHERE id = ? AND repository = ?', id, name);
  if (!row || row.state === 'cancelled') fail(404, 'BLOB_UPLOAD_UNKNOWN', 'blob upload unknown to registry');
  return row;
}
async function append(request: Request, env: RegistryEnv, name: string, row: Row): Promise<number> {
  if (row.state !== 'open') fail(409, 'BLOB_UPLOAD_INVALID', 'upload is being finalized');
  checkRange(request, row.offset);
  if (!request.body) return row.offset;
  const key = `oci/chunks/${row.id}/${crypto.randomUUID()}`;
  const staged = await stageBody(request.body, env.STAGING, key, { maxBytes: MAX_CHUNK });
  if (!staged.size) { await env.STAGING.delete(key); return row.offset; }
  const raw = request.headers.get('content-range');
  if (raw) {
    const m = /^(?:bytes\s+)?(\d+)-(\d+)$/.exec(raw)!;
    if (Number(m[2]) - Number(m[1]) + 1 !== staged.size) { await env.STAGING.delete(key); fail(416, 'BLOB_UPLOAD_INVALID', 'content range length does not match body'); }
  }
  let results;
  try {
    results = await env.DB.batch([
      env.DB.prepare("INSERT INTO oci_chunks (upload_id, offset, size, object_key) SELECT id, offset, ?, ? FROM oci_uploads WHERE id = ? AND repository = ? AND offset = ? AND state = 'open'").bind(staged.size, key, row.id, name, row.offset),
      env.DB.prepare("UPDATE oci_uploads SET offset = offset + ? WHERE id = ? AND repository = ? AND offset = ? AND state = 'open' AND EXISTS (SELECT 1 FROM oci_chunks WHERE upload_id = ? AND offset = ? AND object_key = ?)").bind(staged.size, row.id, name, row.offset, row.id, row.offset, key),
    ]);
  } catch {
    const committed = await first(env, 'SELECT object_key FROM oci_chunks WHERE upload_id=? AND offset=?', row.id, row.offset).catch(() => null);
    if (committed?.object_key === key) return row.offset + staged.size;
    if (committed) await env.STAGING.delete(key);
    fail(503, 'BLOB_UPLOAD_INVALID', 'upload offset could not be confirmed');
  }
  if (!changes(results[0]) || !changes(results[1])) {
    await env.STAGING.delete(key);
    fail(416, 'BLOB_UPLOAD_INVALID', 'upload offset changed');
  }
  return row.offset + staged.size;
}
function chunkStream(env: RegistryEnv, chunks: Row[]): ReadableStream<Uint8Array> {
  let index = 0; let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  return new ReadableStream({
    async pull(controller) {
      for (;;) {
        if (!reader) {
          if (index === chunks.length) { controller.close(); return; }
          const obj = await env.STAGING.get(chunks[index++].object_key);
          if (!obj) throw new Error('staged upload chunk missing');
          reader = obj.body.getReader();
        }
        const part = await reader.read();
        if (!part.done) { controller.enqueue(part.value); return; }
        reader.releaseLock(); reader = undefined;
      }
    },
    async cancel() { await reader?.cancel(); },
  });
}
// Reclaim only terminal sessions. Keep failed deletions recorded for a later retry.
async function cleanupChunks(env: RegistryEnv, id: string): Promise<void> {
  const chunks = await all(env, "SELECT c.* FROM oci_chunks c JOIN oci_uploads u ON u.id=c.upload_id WHERE c.upload_id=? AND u.state IN ('complete','cancelled')", id);
  for (const chunk of chunks) {
    try {
      await env.STAGING.delete(chunk.object_key);
      await env.DB.prepare("DELETE FROM oci_chunks WHERE upload_id=? AND offset=? AND object_key=? AND EXISTS (SELECT 1 FROM oci_uploads WHERE id=? AND state IN ('complete','cancelled'))").bind(id, chunk.offset, chunk.object_key, id).run();
    } catch { /* A later receipt retry may reclaim this chunk. */ }
  }
}
async function finish(request: Request, env: RegistryEnv, name: string, row: Row, digest: string): Promise<Response> {
  checkDigest(digest);
  if (row.state === 'complete') {
    if (row.digest !== digest) fail(400, 'DIGEST_INVALID', 'upload completed with a different digest');
    await cleanupChunks(env, row.id).catch(() => {});
    return response(201, { Location: `/v2/${name}/blobs/${digest}`, 'Docker-Content-Digest': digest });
  }
  if (row.state === 'finalizing' && row.leased_at < Date.now() - 300000) {
    await env.DB.prepare("UPDATE oci_uploads SET state='open' WHERE id=? AND repository=? AND state='finalizing' AND lease=? AND leased_at=?").bind(row.id, name, row.lease, row.leased_at).run();
    row = await session(env, name, row.id);
  }
  const offset = await append(request, env, name, row);
  const lease = crypto.randomUUID(); const now = Date.now();
  const lock = await env.DB.prepare("UPDATE oci_uploads SET state = 'finalizing', lease = ?, leased_at = ? WHERE id = ? AND repository = ? AND offset = ? AND state = 'open'").bind(lease, now, row.id, name, offset).run();
  if (!changes(lock)) fail(409, 'BLOB_UPLOAD_INVALID', 'upload is being finalized');
  const key = `oci/blobs/${crypto.randomUUID()}`;
  let publishing = false;
  try {
    const chunks = await all(env, 'SELECT * FROM oci_chunks WHERE upload_id = ? ORDER BY offset', row.id);
    const stored = await stageBody(chunkStream(env, chunks), env.ARTIFACTS, key, { maxBytes: Number.MAX_SAFE_INTEGER });
    if (stored.size !== offset || `sha256:${stored.sha256}` !== digest) fail(400, 'DIGEST_INVALID', 'uploaded content does not match the provided digest');
    publishing = true;
    const result = await env.DB.batch([
      env.DB.prepare("INSERT INTO oci_blobs(repository,digest,object_key,size) SELECT repository,?,?,? FROM oci_uploads WHERE id=? AND repository=? AND state='finalizing' AND lease=? ON CONFLICT(repository,digest) DO NOTHING").bind(digest, key, stored.size, row.id, name, lease),
      env.DB.prepare("UPDATE oci_uploads SET state='complete', digest=?, blob_key=(SELECT object_key FROM oci_blobs WHERE repository=? AND digest=?), size=? WHERE id=? AND repository=? AND state='finalizing' AND lease=?").bind(digest, name, digest, stored.size, row.id, name, lease),
    ]);
    if (!changes(result[1])) fail(409, 'BLOB_UPLOAD_INVALID', 'upload finalization lease expired');
    if (!changes(result[0])) await env.ARTIFACTS.delete(key).catch(() => {});
    await cleanupChunks(env, row.id).catch(() => {});
    return response(201, { Location: `/v2/${name}/blobs/${digest}`, 'Docker-Content-Digest': digest });
  } catch (e) {
    if (publishing) {
      const current = await first(env, 'SELECT state, digest, blob_key FROM oci_uploads WHERE id=? AND repository=?', row.id, name).catch(() => null);
      if (current?.state === 'complete' && current.digest === digest) {
        if (current.blob_key !== key) await env.ARTIFACTS.delete(key).catch(() => {});
        await cleanupChunks(env, row.id).catch(() => {});
        return response(201, { Location: `/v2/${name}/blobs/${digest}`, 'Docker-Content-Digest': digest });
      }
    } else {
      await env.ARTIFACTS.delete(key);
    }
    await env.DB.prepare("UPDATE oci_uploads SET state='open', lease=NULL, leased_at=NULL WHERE id=? AND repository=? AND state='finalizing' AND lease=?").bind(row.id, name, lease).run();
    throw e;
  }
}

// Select only an operator-configured HTTPS origin matching the repository host.
function mirrorOrigin(env: RegistryEnv, name: string): URL | null {
  const parts = name.split('/');
  if (parts.length < 2 || (!parts[0].includes('.') && parts[0] !== 'localhost')) return null;
  for (const configured of (env.OCI_UPSTREAMS || '').split(',')) {
    try {
      const origin = new URL(configured.trim());
      if (origin.protocol === 'https:' && origin.origin === configured.trim() && !origin.username && !origin.password && origin.host === parts[0]) return origin;
    } catch { /* Ignore malformed operator configuration. */ }
  }
  return null;
}

// Admit an OCI image/index and its entire verified closure in one D1 batch.
async function mirrorManifest(env: RegistryEnv, name: string, digest: string, priorManifestBytes = 0): Promise<void> {
  if (sealed(env)) return;
  const origin = mirrorOrigin(env, name);
  if (!origin) return;
  const upstreamRepo = name.split('/').slice(1).join('/');
  const fetchUpstream = ociUpstream(env, origin, upstreamRepo);
  const attest = mirrorAttestor(env, origin, upstreamRepo, fetchUpstream);
  type Candidate = {key:string; digest:string; size:number; kind:'manifest'|'blob'; media?:string; subject?:string|null; artifactType?:string|null; annotations?:string|null};
  const candidates: Candidate[] = [];
  const entries = new Map<string, {kind:'manifest'|'blob'; size:number; media?:string}>();
  let total = 0;
  let manifestBytes = priorManifestBytes;
  const maxManifestBytes = 8 * 1024 * 1024;
  let publishAttempted = false;
  const image = 'application/vnd.oci.image.manifest.v1+json';
  const index = 'application/vnd.oci.image.index.v1+json';
  const upstream = (suffix: string) => new URL(`/v2/${upstreamRepo}/${suffix}`, origin);
  const validate = (d: any) => {
    if (!d || typeof d !== 'object' || !digestRE.test(d.digest || '') || !Number.isSafeInteger(d.size) || d.size < 0 || typeof d.mediaType !== 'string' || !d.mediaType) fail(400,'MANIFEST_INVALID','invalid upstream descriptor');
  };
  async function visit(ref: string, kind: 'manifest'|'blob', size?: number, media?: string, depth = 0): Promise<void> {
    if (depth > 8 || entries.size >= 256) fail(400,'MANIFEST_INVALID','upstream closure exceeds traversal limit');
    const seen = entries.get(ref);
    if (seen) {
      if (seen.kind !== kind || (size !== undefined && seen.size !== size) || (kind === 'manifest' && media && seen.media !== media)) fail(400,'MANIFEST_INVALID','conflicting upstream descriptor');
      return;
    }
    if (kind === 'manifest' && media && media !== image && media !== index) fail(400,'UNSUPPORTED','upstream manifest media type unsupported');
    if (kind === 'blob' && (size === undefined || size > 512 * 1024 * 1024)) fail(400,'MANIFEST_INVALID','upstream blob exceeds limit');
    const fetched = await fetchUpstream(upstream(`${kind === 'manifest' ? 'manifests' : 'blobs'}/${ref}`), kind === 'manifest' ? {headers:{Accept:`${image}, ${index}`}} : undefined);
    if (fetched.status !== 200) await rejectUpstream(kind,fetched);
    const responseMedia = (fetched.headers.get('content-type') || '').split(';',1)[0].trim();
    if (kind === 'manifest' && ((responseMedia !== image && responseMedia !== index) || (media && responseMedia !== media))) await rejectUpstream('manifest',fetched);
    const key = `oci/mirrors/${crypto.randomUUID()}`;
    const remaining = maxManifestBytes - manifestBytes;
    if (kind === 'manifest' && (remaining <= 0 || (size !== undefined && size > remaining))) fail(400,'MANIFEST_INVALID','upstream manifests exceed aggregate limit');
    const staged = await stageBody(fetched.body, env.ARTIFACTS, key, {maxBytes:kind === 'manifest' ? Math.min(MAX_MANIFEST, remaining) : size, expectedSha256:ref.slice(7)});
    if (kind === 'manifest') manifestBytes += staged.size;
    const candidate: Candidate = {key,digest:ref,size:staged.size,kind,...(kind === 'manifest' ? {media:responseMedia} : {})};
    candidates.push(candidate);
    if (size !== undefined && staged.size !== size) fail(400,'MANIFEST_INVALID','upstream descriptor size mismatch');
    total += staged.size; if (total > 1024 * 1024 * 1024) fail(400,'MANIFEST_INVALID','upstream closure exceeds size limit');
    entries.set(ref,{kind,size:staged.size,media:responseMedia});
    if (kind === 'blob') return;
    const object = await env.ARTIFACTS.get(key); if (!object) throw new Error('mirror manifest missing');
    let doc: any; try { doc = JSON.parse(await object.text()); } catch { fail(400,'MANIFEST_INVALID','upstream manifest is not JSON'); }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.schemaVersion !== 2 || (doc.mediaType !== undefined && doc.mediaType !== responseMedia)) fail(400,'MANIFEST_INVALID','upstream manifest is invalid');
    const subject = doc.subject?.digest;
    if (subject !== undefined && (typeof subject !== 'string' || !digestRE.test(subject))) fail(400,'MANIFEST_INVALID','invalid upstream subject');
    if (doc.artifactType !== undefined && (typeof doc.artifactType !== 'string' || doc.artifactType.length > 1024)) fail(400,'MANIFEST_INVALID','invalid upstream artifact type');
    let annotations: string | null = null;
    if (doc.annotations !== undefined) {
      if (!doc.annotations || typeof doc.annotations !== 'object' || Array.isArray(doc.annotations) || Object.values(doc.annotations).some(v => typeof v !== 'string')) fail(400,'MANIFEST_INVALID','invalid upstream annotations');
      annotations = JSON.stringify(doc.annotations);
      if (new TextEncoder().encode(annotations!).byteLength > 16384) fail(400,'MANIFEST_INVALID','upstream annotations exceed limit');
    }
    candidate.subject = subject ?? null;
    candidate.artifactType = doc.artifactType ?? null;
    candidate.annotations = annotations;
    let descriptors: any[];
    if (responseMedia === image) {
      if (!doc.config || !Array.isArray(doc.layers) || doc.layers.length > 127) fail(400,'MANIFEST_INVALID','invalid upstream image');
      descriptors = [doc.config,...doc.layers];
    } else {
      if (!Array.isArray(doc.manifests) || doc.manifests.length > 127) fail(400,'MANIFEST_INVALID','invalid upstream index');
      descriptors = doc.manifests;
    }
    // Retain only fields needed for recursion across awaited child fetches.
    const children = descriptors.map(d => { validate(d); return {digest:d.digest,size:d.size,mediaType:d.mediaType}; });
    doc = undefined; descriptors = [];
    for (const d of children) await visit(d.digest,responseMedia === image ? 'blob' : 'manifest',d.size,d.mediaType,depth+1);
  }
  try {
    const receipt = await attest(digest);
    await visit(digest,'manifest');
    const prior = await first(env,'SELECT r.name, m.repository AS mirror FROM oci_repositories r LEFT JOIN oci_mirrors m ON m.repository=r.name WHERE r.name=?',name);
    if (prior && !prior.mirror) fail(404,'NAME_UNKNOWN','repository name not known to registry');
    const statements = [
      env.DB.prepare("INSERT INTO oci_repositories(name,owner) VALUES(?,'@oci-mirror') ON CONFLICT(name) DO NOTHING").bind(name),
      env.DB.prepare("INSERT INTO oci_mirrors(repository,origin) SELECT name,? FROM oci_repositories WHERE name=? AND owner='@oci-mirror' ON CONFLICT(repository) DO NOTHING").bind(origin.origin,name),
      ...candidates.map(c => c.kind === 'blob'
        ? env.DB.prepare("INSERT INTO oci_blobs(repository,digest,object_key,size) SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM oci_mirrors WHERE repository=? AND origin=?) ON CONFLICT(repository,digest) DO NOTHING").bind(name,c.digest,c.key,c.size,name,origin.origin)
        : env.DB.prepare("INSERT INTO oci_manifests(repository,digest,object_key,size,media_type,subject,artifact_type,annotations) SELECT ?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM oci_mirrors WHERE repository=? AND origin=?) ON CONFLICT(repository,digest) DO NOTHING").bind(name,c.digest,c.key,c.size,c.media,c.subject ?? null,c.artifactType ?? null,c.annotations ?? null,name,origin.origin)),
    ];
    statements.push(env.DB.prepare('INSERT INTO oci_mirror_attestations(repository,digest,status,identity,issuer,predicate) SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM oci_mirrors WHERE repository=? AND origin=?) ON CONFLICT(repository,digest) DO UPDATE SET status=excluded.status, identity=excluded.identity, issuer=excluded.issuer, predicate=excluded.predicate WHERE excluded.identity IS NOT NULL').bind(name,digest,receipt.status,receipt.identity ?? null,receipt.issuer ?? null,receipt.predicate ?? null,name,origin.origin));
    for (const child of candidates) {
      if (child.kind !== 'manifest' || child.digest === digest) continue;
      statements.push(env.DB.prepare(`
        INSERT OR IGNORE INTO oci_mirror_manifest_coverage(repository,digest,root_digest)
        SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM oci_mirrors WHERE repository=? AND origin=?)
      `).bind(name,child.digest,digest,name,origin.origin));
    }
    publishAttempted = true;
    const result = await env.DB.batch(statements);
    for (let i=0; i<candidates.length; i++) if (!changes(result[i+2])) await env.ARTIFACTS.delete(candidates[i].key).catch(() => {});
  } catch (e) {
    if (e instanceof OCIError || e instanceof UpstreamResponseError) throw e;
    fail(400,'UNSUPPORTED','upstream image could not be verified or fetched');
  } finally {
    if (!publishAttempted) await Promise.allSettled(candidates.map(c => env.ARTIFACTS.delete(c.key)));
  }
}

// Rebuild legacy index ancestry from digest-checked local manifests. Image layers
// were verified on admission and do not need to be downloaded again.
async function cachedDescendants(env: RegistryEnv, repository: string, root: string): Promise<string[]> {
  const seen = new Map<string, Row>();
  let budget = 8 * 1024 * 1024;
  async function visit(digest: string, depth: number, descriptor?: {size:number; mediaType:string}) {
    const known = seen.get(digest);
    if (!known && (depth > 8 || seen.size >= 256)) throw new Error('Cached index exceeds traversal budget');
    const row = known ?? await first(env,'SELECT size,media_type,object_key FROM oci_manifests WHERE repository=? AND digest=?',repository,digest);
    if (!row || (descriptor && (descriptor.size !== row.size || descriptor.mediaType !== row.media_type))) throw new Error('Cached index descriptor mismatch');
    if (known) return;
    seen.set(digest,row);
    if (row.media_type === 'application/vnd.oci.image.manifest.v1+json') return;
    if (row.media_type !== 'application/vnd.oci.image.index.v1+json' || row.size > MAX_MANIFEST || row.size > budget) throw new Error('Unsupported cached index');
    const obj = await env.ARTIFACTS.get(row.object_key);
    if (!obj || obj.size !== row.size) throw new Error('Cached index unavailable');
    budget -= obj.size;
    const bytes = await obj.arrayBuffer();
    if ('sha256:' + createHash('sha256').update(new Uint8Array(bytes)).digest('hex') !== digest) throw new Error('Cached index digest mismatch');
    const index = JSON.parse(new TextDecoder().decode(bytes));
    if (index.schemaVersion !== 2 || !Array.isArray(index.manifests) || index.manifests.length > 127) throw new Error('Invalid cached index');
    for (const d of index.manifests) {
      if (!d || !digestRE.test(d.digest) || !Number.isSafeInteger(d.size)) throw new Error('Invalid cached descriptor');
      await visit(d.digest,depth+1,d);
    }
  }
  await visit(root,0);
  seen.delete(root);
  return [...seen.keys()];
}

async function qualifyCached(env: RegistryEnv, repository: string, origin: string, digest: string): Promise<boolean> {
  if (await eligibleMirrorManifest(env,origin,repository,digest)) return true;
  if (sealed(env)) return false;
  const allowed = mirrorOrigin(env,repository);
  if (!allowed || allowed.origin !== origin) return false;
  const remote = repository.split('/').slice(1).join('/');
  const attest = mirrorAttestor(env,allowed,remote,ociUpstream(env,allowed,remote));
  const parents = await all(env,'SELECT root_digest FROM oci_mirror_manifest_coverage WHERE repository=? AND digest=? ORDER BY root_digest LIMIT 4',repository,digest);
  for (const root of [digest,...parents.map(r => r.root_digest)]) {
    try {
      const receipt = await attest(root);
      if (receipt.status !== 'upstream-publisher') continue;
      const descendants = await cachedDescendants(env,repository,root);
      if (root !== digest && !descendants.includes(digest)) continue;
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO oci_mirror_attestations(repository,digest,status,identity,issuer,predicate)
          VALUES (?,?,?,?,?,?) ON CONFLICT(repository,digest) DO UPDATE SET
          status=excluded.status,identity=excluded.identity,issuer=excluded.issuer,predicate=excluded.predicate`)
          .bind(repository,root,receipt.status,receipt.identity,receipt.issuer,receipt.predicate),
        ...descendants.map(child => env.DB.prepare('INSERT OR IGNORE INTO oci_mirror_manifest_coverage(repository,digest,root_digest) VALUES(?,?,?)').bind(repository,child,root)),
      ]);
      return await eligibleMirrorManifest(env,origin,repository,digest);
    } catch { /* Another signed root may cover this immutable digest. */ }
  }
  return false;
}

// A refresh token fences concurrent tag lookups: an earlier response cannot
// replace a tag after a later lookup has started.
async function mirrorTag(env: RegistryEnv, name: string, tag: string): Promise<void> {
  if (sealed(env)) return;
  const origin = mirrorOrigin(env, name);
  if (!origin) return;
  const previous = await first(env, 'SELECT digest FROM oci_tags WHERE repository=? AND tag=?', name, tag);
  // Match upstream's 24-hour default; zero pins the first resolved digest.
  const rawTTL = (env as RegistryEnv & { OCI_MIRROR_TAG_TTL_SECONDS?: string }).OCI_MIRROR_TAG_TTL_SECONDS;
  const ttl = rawTTL === undefined ? 86400 : Number(rawTTL);
  if (!Number.isSafeInteger(ttl) || ttl < 0) fail(400,'UNSUPPORTED','invalid OCI mirror tag TTL');
  if (previous && ttl === 0) return;
  if (previous && await eligibleMirrorManifest(env,origin.origin,name,previous.digest)) {
    const refresh = await first(env,'SELECT checked_at FROM oci_mirror_tag_refreshes WHERE repository=? AND tag=?',name,tag);
    if (refresh && Date.now() - refresh.checked_at < ttl * 1000) return;
  }
  const token = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO oci_mirror_tag_refreshes(repository,tag,token) VALUES(?,?,?) ON CONFLICT(repository,tag) DO UPDATE SET token=excluded.token').bind(name,tag,token).run();
  const key = `oci/tag-checks/${crypto.randomUUID()}`;
  try {
    const repo = name.split('/').slice(1).join('/');
    const fetchUpstream = ociUpstream(env, origin, repo);
    const remote = await fetchUpstream(new URL(`/v2/${repo}/manifests/${tag}`, origin), {headers:{Accept:'application/vnd.oci.image.manifest.v1+json, application/vnd.oci.image.index.v1+json'}});
    if (remote.status !== 200 || !['application/vnd.oci.image.manifest.v1+json','application/vnd.oci.image.index.v1+json'].includes((remote.headers.get('content-type') || '').split(';',1)[0].trim())) await rejectUpstream('tag',remote);
    const staged = await stageBody(remote.body, env.STAGING, key, {maxBytes:MAX_MANIFEST});
    const digest = `sha256:${staged.sha256}`;
    const advertised = remote.headers.get('docker-content-digest');
    if (advertised && advertised !== digest) fail(400,'DIGEST_INVALID','upstream tag digest does not match its body');
    const present = await first(env,'SELECT digest FROM oci_manifests WHERE repository=? AND digest=?',name,digest);
    if (!present) await mirrorManifest(env,name,digest,staged.size);
    else if (!await qualifyCached(env,name,origin.origin,digest)) fail(404,'MANIFEST_UNKNOWN','tag target has no evidence from the required publisher');
    const guard = tagEvidenceGuard(env,origin.origin,name,digest);
    await env.DB.prepare("INSERT INTO oci_tags(repository,tag,digest) SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM oci_manifests WHERE repository=? AND digest=?) AND EXISTS (SELECT 1 FROM oci_mirror_tag_refreshes WHERE repository=? AND tag=? AND token=?)" + guard.sql + " ON CONFLICT(repository,tag) DO UPDATE SET digest=excluded.digest").bind(name,tag,digest,name,digest,name,tag,token,...guard.args).run();
  } catch (e) {
    // A known tag remains useful during upstream failures or failed verification.
    if (!previous) throw e;
  } finally {
    await env.STAGING.delete(key).catch(() => {});
    await env.DB.prepare('UPDATE oci_mirror_tag_refreshes SET checked_at=? WHERE repository=? AND tag=? AND token=?').bind(Date.now(),name,tag,token).run();
  }
}

export async function ociRoutes(request: Request, env: RegistryEnv): Promise<Response | null> {
  const url = new URL(request.url); const path = url.pathname;
  if (path !== '/v2/' && !path.startsWith('/v2/')) return null;
  try {
    let actor;
    try { actor = await principal(request, env, 'either'); }
    catch { fail(401, 'UNAUTHORIZED', 'authentication required'); }
    if (path === '/v2/' && request.method === 'GET') return json(200, {});
    const match = /^\/v2\/(.+)\/(blobs\/uploads(?:\/[^/]*)?|blobs\/[^/]+|manifests\/[^/]+|tags\/list|referrers\/[^/]+)$/.exec(path);
    if (!match) fail(404, 'NAME_UNKNOWN', 'repository name not known to registry');
    const [, name, action] = match;
    if (name.length > 255 || !repoRE.test(name)) fail(400, 'NAME_INVALID', 'invalid repository name');
    const method = request.method;
    const write = ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method);
    if (write && actor.role === 'read') fail(404, 'NAME_UNKNOWN', 'repository name not known to registry');
    const create = (method === 'POST' && action === 'blobs/uploads/') || (method === 'PUT' && action.startsWith('manifests/'));
    let repository = await first(env, 'SELECT * FROM oci_repositories WHERE name=?', name);
    if (!repository && create) {
      const firstPart = name.split('/')[0];
      if (name.includes('/') && (firstPart.includes('.') || firstPart === 'localhost')) fail(403, 'DENIED', 'registry host names cannot be used for pushed repositories');
      await env.DB.prepare('INSERT INTO oci_repositories(name,owner) VALUES(?,?) ON CONFLICT(name) DO NOTHING').bind(name, actor.id).run();
      repository = await first(env, 'SELECT * FROM oci_repositories WHERE name=?', name);
    }
    let mirror = repository ? await first(env, 'SELECT * FROM oci_mirrors WHERE repository=?', name) : null;
    if (repository && !mirror && actor.role !== 'admin' && repository.owner !== actor.id) fail(404, 'NAME_UNKNOWN', 'repository name not known to registry');
    if (mirror && write) fail(404, 'NAME_UNKNOWN', 'repository name not known to registry');
    if ((!repository || mirror) && (method === 'GET' || method === 'HEAD') && action.startsWith('manifests/')) {
      const ref = action.slice(10);
      if (digestRE.test(ref) && (!repository || !(await first(env, 'SELECT digest FROM oci_manifests WHERE repository=? AND digest=?', name, ref)))) {
        await mirrorManifest(env, name, ref);
      } else if (tagRE.test(ref)) {
        await mirrorTag(env, name, ref);
      }
      repository = await first(env, 'SELECT * FROM oci_repositories WHERE name=?', name);
      mirror = repository ? await first(env, 'SELECT * FROM oci_mirrors WHERE repository=?', name) : null;
    }
    if (!repository && !action.startsWith('referrers/')) fail(404, 'NAME_UNKNOWN', 'repository name not known to registry');
    if (method === 'POST' && action === 'blobs/uploads/') {
      const mount = url.searchParams.get('mount'); const from = url.searchParams.get('from');
      if (mount && from && digestRE.test(mount) && repoRE.test(from)) {
        const source = await first(env, 'SELECT * FROM oci_repositories WHERE name=?', from);
        const blob = source && (actor.role === 'admin' || source.owner === actor.id) ? await first(env, 'SELECT * FROM oci_blobs WHERE repository=? AND digest=?', from, mount) : null;
        if (blob) {
          await env.DB.prepare('INSERT INTO oci_blobs(repository,digest,object_key,size) VALUES(?,?,?,?) ON CONFLICT(repository,digest) DO NOTHING').bind(name, mount, blob.object_key, blob.size).run();
          return response(201, { Location: `/v2/${name}/blobs/${mount}`, 'Docker-Content-Digest': mount });
        }
      }
      const id = crypto.randomUUID();
      await env.DB.prepare('INSERT INTO oci_uploads(id,repository,owner) VALUES(?,?,?)').bind(id, name, actor.id).run();
      const row = await session(env, name, id); const digest = url.searchParams.get('digest');
      if (digest) return await finish(request, env, name, row, digest);
      return response(202, uploadHeaders(name, id, 0));
    }
    if (action.startsWith('blobs/uploads/')) {
      const id = action.slice('blobs/uploads/'.length); const row = await session(env, name, id);
      if (method === 'GET') return response(204, uploadHeaders(name, id, row.offset));
      if (method === 'PATCH') { const offset = await append(request, env, name, row); return response(202, uploadHeaders(name, id, offset)); }
      if (method === 'PUT') { const digest = url.searchParams.get('digest'); if (!digest) fail(400, 'DIGEST_INVALID', 'digest query parameter is required'); return await finish(request, env, name, row, digest); }
      if (method === 'DELETE') {
        const result = await env.DB.prepare("UPDATE oci_uploads SET state='cancelled' WHERE id=? AND repository=? AND state='open'").bind(id, name).run();
        if (!changes(result)) fail(409, 'BLOB_UPLOAD_INVALID', 'upload is being finalized');
        await cleanupChunks(env, id).catch(() => {});
        return response(204);
      }
    }
    if (action.startsWith('blobs/')) {
      const digest = action.slice(6);
      if (method === 'DELETE') { if (actor.role !== 'admin') fail(404, 'NAME_UNKNOWN', 'repository name not known to registry'); fail(405, 'UNSUPPORTED', 'direct blob deletion is unsupported'); }
      if (!digestRE.test(digest)) fail(404, 'BLOB_UNKNOWN', 'blob unknown to registry');
      const blob = await first(env, 'SELECT * FROM oci_blobs WHERE repository=? AND digest=?', name, digest);
      if (!blob) fail(404, 'BLOB_UNKNOWN', 'blob unknown to registry');
      if (method === 'HEAD') return response(200, { 'Content-Length': String(blob.size), 'Docker-Content-Digest': digest });
      if (method === 'GET') return response(307, { Location: await downloadURL(request, env, blob.object_key) });
    }
    if (action === 'tags/list' && method === 'GET') {
      const raw = url.searchParams.get('n'); const n = raw && /^\d+$/.test(raw) ? Math.min(Number(raw), 10000) : 10000;
      const rows = await all(env, 'SELECT tag FROM oci_tags WHERE repository=? AND tag>? ORDER BY tag LIMIT ?', name, url.searchParams.get('last') || '', n);
      return json(200, { name, tags: rows.map(r => r.tag) });
    }
    if (action.startsWith('referrers/') && method === 'GET') {
      const digest = action.slice(10); checkDigest(digest);
      const filter = url.searchParams.get('artifactType');
      const rows = repository ? await all(env, 'SELECT * FROM oci_manifests WHERE repository=? AND subject=? AND (? IS NULL OR artifact_type=?) ORDER BY digest', name, digest, filter, filter) : [];
      const manifests = rows.map(r => ({ mediaType: r.media_type, digest: r.digest, size: r.size, ...(r.artifact_type ? { artifactType: r.artifact_type } : {}), ...(r.annotations ? { annotations: JSON.parse(r.annotations) } : {}) }));
      return response(200, { 'Content-Type': 'application/vnd.oci.image.index.v1+json', ...(filter && repository ? { 'OCI-Filters-Applied': 'artifactType' } : {}) }, JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests }));
    }
    if (action.startsWith('manifests/')) {
      const ref = action.slice(10); if (!(digestRE.test(ref) || tagRE.test(ref))) fail(400, 'MANIFEST_INVALID', 'invalid manifest reference');
      if (method === 'PUT') {
        if (!request.body) fail(400, 'MANIFEST_INVALID', 'manifest is empty');
        const key = `oci/manifests/${crypto.randomUUID()}`;
        const staged = await stageBody(request.body, env.ARTIFACTS, key, { maxBytes: MAX_MANIFEST });
        let publishing = false;
        try {
          const obj = await env.ARTIFACTS.get(key); if (!obj) throw new Error('manifest object missing');
          let doc: any; try { doc = JSON.parse(await obj.text()); } catch { fail(400, 'MANIFEST_INVALID', 'manifest is not valid JSON'); }
          if (!doc || typeof doc !== 'object' || Array.isArray(doc)) fail(400, 'MANIFEST_INVALID', 'manifest must be a JSON object');
          const digest = `sha256:${staged.sha256}`;
          if (ref.includes(':') && ref !== digest) fail(400, 'DIGEST_INVALID', 'manifest does not match digest');
          const media = (request.headers.get('content-type') || 'application/vnd.oci.image.manifest.v1+json').split(';', 1)[0].trim();
          const images = ['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json'];
          const indexes = ['application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json'];
          const isImage = images.includes(media), isIndex = indexes.includes(media);
          if ((!isImage && !isIndex) || doc.schemaVersion !== 2 || (doc.mediaType !== undefined && doc.mediaType !== media)) fail(400, 'MANIFEST_INVALID', 'unsupported or invalid manifest media type');
          if ((isImage && (!doc.config || !Array.isArray(doc.layers))) || (isIndex && !Array.isArray(doc.manifests))) fail(400, 'MANIFEST_INVALID', 'manifest is missing required descriptors');
          const descriptors = isImage ? [doc.config, ...doc.layers] : doc.manifests;
          for (const descriptor of descriptors) {
            if (!descriptor || typeof descriptor !== 'object' || !digestRE.test(descriptor.digest || '') || !Number.isSafeInteger(descriptor.size) || descriptor.size < 0 || typeof descriptor.mediaType !== 'string' || !descriptor.mediaType) fail(400, 'MANIFEST_INVALID', 'invalid content descriptor');
            const known = isImage
              ? await first(env, 'SELECT size FROM oci_blobs WHERE repository=? AND digest=?', name, descriptor.digest)
              : await first(env, 'SELECT size,media_type FROM oci_manifests WHERE repository=? AND digest=?', name, descriptor.digest);
            if (!known || known.size !== descriptor.size || (isIndex && known.media_type !== descriptor.mediaType)) fail(404, 'MANIFEST_BLOB_UNKNOWN', 'manifest references content not present in this repository with the declared size and type');
          }
          const statements = [env.DB.prepare('INSERT INTO oci_manifests(repository,digest,object_key,size,media_type,subject,artifact_type,annotations) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(repository,digest) DO NOTHING').bind(name,digest,key,staged.size,media,doc.subject?.digest || null,doc.artifactType || null,doc.annotations ? JSON.stringify(doc.annotations) : null)];
          if (!ref.includes(':')) statements.push(env.DB.prepare('INSERT INTO oci_tags(repository,tag,digest) VALUES(?,?,?) ON CONFLICT(repository,tag) DO UPDATE SET digest=excluded.digest').bind(name,ref,digest));
          publishing = true;
          const results = await env.DB.batch(statements);
          if (!changes(results[0])) await env.ARTIFACTS.delete(key).catch(() => {});
          return response(201, { Location: `/v2/${name}/manifests/${digest}`, 'Docker-Content-Digest': digest, ...(typeof doc.subject?.digest === 'string' ? { 'OCI-Subject': doc.subject.digest } : {}) });
        } catch (e) { if (!publishing) await env.ARTIFACTS.delete(key); throw e; }
      }
      const manifest = await first(env, 'SELECT m.* FROM oci_manifests m WHERE m.repository=? AND m.digest=COALESCE((SELECT digest FROM oci_tags WHERE repository=? AND tag=?),?)', name,name,ref,ref);
      if (!manifest) fail(404, 'MANIFEST_UNKNOWN', 'manifest unknown to registry');
      if (mirror && (method === 'GET' || method === 'HEAD') && !await qualifyCached(env, name, mirror.origin, manifest.digest)) {
        fail(404, 'MANIFEST_UNKNOWN', 'cached manifest has no evidence from the required publisher');
      }
      if (method === 'DELETE') {
        if (actor.role !== 'admin') fail(404, 'NAME_UNKNOWN', 'repository name not known to registry');
        if (ref.includes(':')) await env.DB.batch([env.DB.prepare('DELETE FROM oci_tags WHERE repository=? AND digest=?').bind(name,ref),env.DB.prepare('DELETE FROM oci_manifests WHERE repository=? AND digest=?').bind(name,ref)]);
        else await env.DB.prepare('DELETE FROM oci_tags WHERE repository=? AND tag=?').bind(name,ref).run();
        return response(202);
      }
      const headers = { 'Content-Type': manifest.media_type, 'Content-Length': String(manifest.size), 'Docker-Content-Digest': manifest.digest };
      if (method === 'HEAD') return response(200, headers);
      if (method === 'GET') { const obj = await env.ARTIFACTS.get(manifest.object_key); if (!obj) throw new Error('manifest object missing'); return response(200, headers, obj.body); }
    }
    fail(405, 'UNSUPPORTED', 'the operation is not supported');
  } catch (e) {
    if (e instanceof UpstreamResponseError) return json(400, { errors: [{ code: 'UNSUPPORTED', message: e.message, detail: e.detail }] });
    if (e instanceof OCIError) return json(e.status, { errors: [{ code: e.code, message: e.message }] }, e.status === 401 ? { 'WWW-Authenticate': 'Basic realm="terrapod"' } : {});
    return json(500, { errors: [{ code: 'UNKNOWN', message: 'registry operation failed' }] });
  }
}

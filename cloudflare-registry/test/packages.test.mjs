import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const dir = dirname(fileURLToPath(import.meta.url));
const temp = await mkdtemp(join(dir, '.packages-test-'));
process.on('exit', () => rmSync(temp, { recursive: true, force: true }));
await writeFile(join(temp, 'packages.ts'), (await readFile(join(dir, '../src/packages.ts'), 'utf8')).replace("from './core'", "from './core.ts'").replace("from './provenance'", "from './provenance.ts'"));
await writeFile(join(temp, 'provenance.ts'), (await readFile(join(dir, '../src/provenance.ts'), 'utf8')).replace("from './core'", "from './core.ts'").replace("from './sigstore-root'", "from './sigstore-root.ts'"));
await writeFile(join(temp, 'sigstore-root.ts'), await readFile(join(dir, '../src/sigstore-root.ts'), 'utf8'));
await writeFile(join(temp, 'core.ts'), `
export class HttpError extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status; } }
export async function principal(request: Request) { if (!request.headers.has('authorization')) throw new HttpError(401, 'Unauthorized'); return { id: 'test', role: 'read' }; }
export function sealed(env: any) { return env.CACHE_ONLY !== 'false'; }
export async function upstreamFetch(env: any, url: URL) { if (sealed(env)) throw new Error('sealed network'); return env.UPSTREAM.fetch(url); }
export async function stageBody(body: ReadableStream, bucket: any, key: string) { const data = new Uint8Array(await new Response(body).arrayBuffer()); bucket.objects.set(key, data); return { key, size: data.length, sha256: '', etag: '' }; }
export async function downloadURL(_request: Request, _env: any, key: string) { return 'https://registry.example/registry-objects/' + key; }
`);
const { packageRoutes } = await import(pathToFileURL(join(temp, 'packages.ts')).href);
const sql = await readFile(join(dir, '../migrations/0040_packages.sql'), 'utf8') + await readFile(join(dir, '../migrations/0047_provenance.sql'), 'utf8') + await readFile(join(dir, '../migrations/0048_pypi_provenance.sql'), 'utf8');
function setup() {
  const db = new DatabaseSync(':memory:'); db.exec(sql);
  const objects = new Map(); const routes = new Map(); const calls = [];
  const env = { CACHE_ONLY: 'false', ARTIFACTS: { objects, async head(k) { return objects.has(k) ? {} : null; }, async delete(k) { objects.delete(k); } }, DB: { prepare(q) { return { bind(...args) { return { async first() { return db.prepare(q).get(...args) ?? null; }, async all() { return { results: db.prepare(q).all(...args) }; }, async run() { return { meta: { changes: Number(db.prepare(q).run(...args).changes) } }; } }; } }; } }, UPSTREAM: { async fetch(url) { calls.push(String(url)); return routes.get(String(url))?.() || new Response('', { status: 404 }); } } };
  async function call(path, auth = true) { try { return await packageRoutes(new Request(`https://registry.example/api/v1/package-cache/${path}`, { headers: auth ? { authorization: 'Bearer token' } : {} }), env); } catch (e) { return new Response(e.message, { status: e.status || 500 }); } }
  return { env, routes, calls, objects, call, db };
}
const hash = (algorithm, text, format = 'hex') => createHash(algorithm).update(text).digest(format);

test('PyPI caches verified files and sealed index exposes only present bytes', async () => {
  const { env, routes, calls, call, objects } = setup();
  routes.set('https://pypi.org/simple/example-pkg/', () => Response.json({ files: [ { filename: 'example_pkg-1-py3-none-any.whl', url: 'https://files.example/a', hashes: { sha256: hash('sha256', 'good') } }, { filename: 'example_pkg-2-py3-none-any.whl', url: 'https://files.example/b', hashes: { sha256: hash('sha256', 'other') } } ] }));
  routes.set('https://files.example/a', () => new Response('good'));
  assert.equal((await call('pypi/simple/example_pkg/', false)).status, 401);
  const index = await (await call('pypi/simple/example_pkg/')).json();
  assert.equal(index.files.length, 2); assert.match(index.files[0].url, /^https:\/\/registry.example\//);
  assert.equal((await call('pypi/simple/example_pkg/example_pkg-1-py3-none-any.whl')).status, 302);
  assert.equal(objects.size, 1);
  env.CACHE_ONLY = 'true'; const before = calls.length;
  const sealedIndex = await (await call('pypi/simple/example_pkg/')).json();
  assert.deepEqual(sealedIndex.files.map(f => f.filename), ['example_pkg-1-py3-none-any.whl']);
  assert.equal((await call('pypi/simple/example_pkg/example_pkg-1-py3-none-any.whl')).status, 302);
  assert.equal((await call('pypi/simple/example_pkg/example_pkg-2-py3-none-any.whl')).status, 404);
  assert.equal(calls.length, before);
});

test('npm scoped packuments rewrite URLs, verify SRI and survive sealing', async () => {
  const { env, routes, calls, call, objects } = setup();
  routes.set('https://registry.npmjs.org/%40scope%2Fpkg', () => Response.json({ name: '@scope/pkg', 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { dist: { tarball: 'https://files.example/pkg-1.0.0.tgz', integrity: `sha512-${hash('sha512', 'package', 'base64')}` } } } }));
  routes.set('https://files.example/pkg-1.0.0.tgz', () => new Response('package'));
  const index = await (await call('npm/@scope%2Fpkg')).json();
  assert.match(index.versions['1.0.0'].dist.tarball, /^https:\/\/registry.example\//);
  assert.equal((await call('npm/@scope%2Fpkg/-/pkg-1.0.0.tgz')).status, 302);
  env.CACHE_ONLY = 'true'; const before = calls.length;
  assert.equal((await call('npm/@scope%2Fpkg')).status, 200);
  assert.equal((await call('npm/@scope%2Fpkg/-/pkg-1.0.0.tgz')).status, 302);
  assert.equal(calls.length, before); assert.equal(objects.size, 1);
});

test('digest mismatch does not publish bytes', async () => {
  const { routes, objects, call } = setup();
  routes.set('https://pypi.org/simple/bad/', () => Response.json({ files: [{ filename: 'bad-1-py3-none-any.whl', url: 'https://files.example/bad', hashes: { sha256: hash('sha256', 'expected') } }] }));
  routes.set('https://files.example/bad', () => new Response('wrong'));
  assert.equal((await call('pypi/simple/bad/bad-1-py3-none-any.whl')).status, 502);
  assert.equal(objects.size, 0);
});

test('Go proxy mirrors checksum bytes and serves cached modules when sealed', async () => {
  const { env, routes, calls, call } = setup();
  routes.set('https://proxy.golang.org/example.org/lib/@v/list', () => new Response('v1.2.3\n'));
  routes.set('https://proxy.golang.org/example.org/lib/@v/v1.2.3.zip', () => new Response('zip'));
  routes.set('https://sum.golang.org/lookup/example.org/lib@v1.2.3', () => new Response('signed lookup'));
  routes.set('https://sum.golang.org/tile/8/0/x001', () => new Response(new Uint8Array([0, 255, 128, 13])));
  assert.equal((await call('go/sumdb/sum.golang.org/supported')).status, 200);
  assert.equal((await call('go/example.org/lib/@v/list')).status, 200);
  assert.equal((await call('go/example.org/lib/@v/v1.2.3.zip')).status, 302);
  assert.equal((await call('go/sumdb/sum.golang.org/lookup/example.org/lib@v1.2.3')).status, 200);
  assert.deepEqual([...new Uint8Array(await (await call('go/sumdb/sum.golang.org/tile/8/0/x001')).arrayBuffer())], [0, 255, 128, 13]);
  env.CACHE_ONLY = 'true'; const before = calls.length;
  assert.equal((await call('go/example.org/lib/@v/v1.2.3.zip')).status, 302);
  assert.equal(await (await call('go/example.org/lib/@v/list')).text(), '');
  assert.deepEqual([...new Uint8Array(await (await call('go/sumdb/sum.golang.org/tile/8/0/x001')).arrayBuffer())], [0, 255, 128, 13]);
  assert.equal((await call('go/sumdb/sum.golang.org/tile/8/0/missing')).status, 404);
  assert.equal(calls.length, before);
});

test('NuGet uses registration hash and filters sealed versions', async () => {
  const { env, routes, calls, objects, call } = setup();
  routes.set('https://api.nuget.org/v3-flatcontainer/foo/index.json', () => Response.json({ versions: ['1.0.0', '2.0.0'] }));
  routes.set('https://api.nuget.org/v3/registration5-gz-semver2/foo/1.0.0.json', () => Response.json({ catalogEntry: { packageHashAlgorithm: 'SHA512', packageHash: hash('sha512', 'nupkg', 'base64') } }));
  routes.set('https://api.nuget.org/v3-flatcontainer/foo/1.0.0/foo.1.0.0.nupkg', () => new Response('nupkg'));
  const service = await (await call('nuget/index.json')).json();
  assert.equal(service.resources[0]['@type'], 'PackageBaseAddress/3.0.0');
  assert.equal((await call('nuget/flat/foo/index.json')).status, 200);
  assert.equal((await call('nuget/flat/foo/1.0.0/foo.1.0.0.nupkg')).status, 302);
  assert.equal(objects.size, 1); env.CACHE_ONLY = 'true'; const before = calls.length;
  assert.deepEqual((await (await call('nuget/flat/foo/index.json')).json()).versions, ['1.0.0']);
  assert.equal((await call('nuget/flat/foo/1.0.0/foo.1.0.0.nupkg')).status, 302);
  assert.equal((await call('nuget/flat/foo/2.0.0/foo.2.0.0.nupkg')).status, 404);
  assert.equal(calls.length, before);
});

test('NuGet rejects mismatched package hashes', async () => {
  const { routes, objects, call } = setup();
  routes.set('https://api.nuget.org/v3/registration5-gz-semver2/foo/1.0.0.json', () => Response.json({ catalogEntry: { packageHashAlgorithm: 'SHA512', packageHash: hash('sha512', 'expected', 'base64') } }));
  routes.set('https://api.nuget.org/v3-flatcontainer/foo/1.0.0/foo.1.0.0.nupkg', () => new Response('wrong'));
  assert.equal((await call('nuget/flat/foo/1.0.0/foo.1.0.0.nupkg')).status, 502);
  assert.equal(objects.size, 0);
});

test('NuGet receives a Basic challenge before making authenticated requests', async () => {
  const { call, calls } = setup();
  const response = await call('nuget/index.json', false);
  assert.equal(response.status, 401);
  assert.match(response.headers.get('www-authenticate'), /^Basic /);
  assert.equal(calls.length, 0);
});

test('npm verifies registry signature against downloaded integrity before publication', async () => {
  const { env, routes, calls, objects, call, db } = setup();
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const integrity = `sha384-${hash('sha384', 'signed bytes', 'base64')}`;
  const signature = sign('sha256', Buffer.from(`pkg@1.0.0:${integrity}`), privateKey).toString('base64');
  const index = sig => ({ name: 'pkg', versions: { '1.0.0': { dist: { tarball: 'https://files.example/pkg-1.0.0.tgz', integrity, signatures: [{ keyid: 'key1', sig }] } } } });
  routes.set('https://registry.npmjs.org/pkg', () => Response.json(index(signature)));
  routes.set('https://registry.npmjs.org/-/npm/v1/keys', () => Response.json({ keys: [{ keyid: 'key1', key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }] }));
  routes.set('https://files.example/pkg-1.0.0.tgz', () => new Response('signed bytes'));
  assert.equal((await call('npm/pkg/-/pkg-1.0.0.tgz')).status, 302);
  assert.equal(db.prepare('SELECT status FROM package_provenance').get().status, 'verified');
  env.CACHE_ONLY = 'true'; const before = calls.length;
  assert.equal((await call('npm/pkg/-/pkg-1.0.0.tgz')).status, 302);
  assert.equal(calls.length, before); assert.equal(objects.size, 1);
});

test('npm rejects bytes matching only an unsigned legacy digest', async () => {
  const { routes, objects, call, db } = setup();
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const integrity = `sha384-${hash('sha384', 'signed bytes', 'base64')}`;
  const sig = sign('sha256', Buffer.from(`pkg@1.0.0:${integrity}`), privateKey).toString('base64');
  routes.set('https://registry.npmjs.org/pkg', () => Response.json({ versions: { '1.0.0': { dist: {
    tarball: 'https://files.example/pkg-1.0.0.tgz', integrity, shasum: hash('sha1', 'different bytes', 'hex'),
    signatures: [{ keyid: 'key1', sig }],
  } } } }));
  routes.set('https://registry.npmjs.org/-/npm/v1/keys', () => Response.json({ keys: [
    { keyid: 'key1', key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') },
  ] }));
  routes.set('https://files.example/pkg-1.0.0.tgz', () => new Response('different bytes'));
  assert.equal((await call('npm/pkg/-/pkg-1.0.0.tgz')).status, 502);
  assert.equal(objects.size, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM package_provenance').get().count, 0);
});

test('npm refuses invalid or unknown registry signatures and retains no object', async () => {
  const { routes, objects, call } = setup();
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const integrity = `sha512-${hash('sha512', 'bytes', 'base64')}`;
  let keyid = 'key1';
  routes.set('https://registry.npmjs.org/pkg', () => Response.json({ versions: { '1.0.0': { dist: { tarball: 'https://files.example/pkg-1.0.0.tgz', integrity, signatures: [{ keyid, sig: 'AAAA' }] } } } }));
  routes.set('https://registry.npmjs.org/-/npm/v1/keys', () => Response.json({ keys: [{ keyid: 'key1', key: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') }] }));
  routes.set('https://files.example/pkg-1.0.0.tgz', () => new Response('bytes'));
  assert.equal((await call('npm/pkg/-/pkg-1.0.0.tgz')).status, 502); assert.equal(objects.size, 0);
  keyid = 'unknown';
  assert.equal((await call('npm/pkg/-/pkg-1.0.0.tgz')).status, 502); assert.equal(objects.size, 0);
});

test('npm records unavailable trust root separately from absent signatures', async () => {
  const { routes, call, db } = setup();
  const integrity = `sha512-${hash('sha512', 'bytes', 'base64')}`;
  routes.set('https://registry.npmjs.org/pkg', () => Response.json({ versions: { '1.0.0': { dist: { tarball: 'https://files.example/pkg-1.0.0.tgz', integrity, signatures: [{ keyid: 'key1', sig: 'AAAA' }] } } } }));
  routes.set('https://files.example/pkg-1.0.0.tgz', () => new Response('bytes'));
  assert.equal((await call('npm/pkg/-/pkg-1.0.0.tgz')).status, 302);
  assert.equal(db.prepare('SELECT status FROM package_provenance').get().status, 'unavailable');
});

test('PyPI verifies a real PEP 740 distribution and rejects modified attestations', async () => {
  const { routes, call, objects, db } = setup();
  const filename = 'pypi_attestations-0.0.31-py3-none-any.whl';
  const wheel = await readFile(join(dir, `fixtures/${filename}`));
  const provenance = JSON.parse(await readFile(join(dir, 'fixtures/pypi-provenance.json'), 'utf8'));
  const digest = hash('sha256', wheel);
  routes.set('https://pypi.org/simple/pypi-attestations/', () => Response.json({ files: [{ filename, url: 'https://files.example/pkg.whl', provenance: `https://pypi.org/integrity/pypi-attestations/0.0.31/${filename}/provenance`, hashes: { sha256: digest } }] }));
  routes.set('https://files.example/pkg.whl', () => new Response(wheel));
  let doc = structuredClone(provenance);
  routes.set(`https://pypi.org/integrity/pypi-attestations/0.0.31/${filename}/provenance`, () => Response.json(doc));
  const entry = doc.attestation_bundles[0].attestations[0];
  entry.envelope.signature = Buffer.alloc(72, 1).toString('base64');
  assert.equal((await call(`pypi/simple/pypi-attestations/${filename}`)).status, 502);
  assert.equal(objects.size, 0);
  doc = structuredClone(provenance);
  assert.equal((await call(`pypi/simple/pypi-attestations/${filename}`)).status, 302);
  const row = db.prepare('SELECT status, identity, issuer FROM package_provenance').get();
  assert.equal(row.status, 'verified'); assert.match(row.identity, /pypi-attestations/); assert.equal(row.issuer, 'https://token.actions.githubusercontent.com');
});


test('PyPI rejects cross-project distribution and stores hyphenated source version', async () => {
  const { routes, objects, call, db } = setup();
  routes.set('https://pypi.org/simple/foo-bar/', () => Response.json({ files: [
    { filename: 'other-1.0.tar.gz', url: 'https://files.example/other', hashes: { sha256: hash('sha256', 'other') } },
    { filename: 'foo-bar-1.2.3.tar.gz', url: 'https://files.example/source', hashes: { sha256: hash('sha256', 'source') } },
  ] }));
  routes.set('https://files.example/other', () => new Response('other'));
  routes.set('https://files.example/source', () => new Response('source'));
  assert.equal((await call('pypi/simple/foo-bar/other-1.0.tar.gz')).status, 502);
  assert.equal(objects.size, 0);
  assert.equal((await call('pypi/simple/foo-bar/foo-bar-1.2.3.tar.gz')).status, 302);
  assert.equal(db.prepare('SELECT version FROM package_provenance').get().version, '1.2.3');
});


test('unattested legacy zip and egg use digest verification with unknown version', async () => {
  const { routes, objects, call, db } = setup();
  let advertised = false;
  routes.set('https://pypi.org/simple/foo-bar/', () => Response.json({ files: ['foo-bar-1.2.zip', 'foo_bar-1.2-py3.10.egg'].map(filename => ({ filename, url: `https://files.example/${filename}`, hashes: { sha256: hash('sha256', 'legacy') }, provenance: advertised ? 'https://pypi.org/integrity/foo-bar/1.2/foo-bar-1.2.zip/provenance' : null })) }));
  for (const file of ['foo-bar-1.2.zip', 'foo_bar-1.2-py3.10.egg']) routes.set(`https://files.example/${file}`, () => new Response('legacy'));
  advertised = true;
  assert.equal((await call('pypi/simple/foo-bar/foo-bar-1.2.zip')).status, 502);
  advertised = false;
  assert.equal((await call('pypi/simple/foo-bar/foo-bar-1.2.zip')).status, 302);
  assert.equal((await call('pypi/simple/foo-bar/foo_bar-1.2-py3.10.egg')).status, 302);
  assert.deepEqual(db.prepare('SELECT version, status FROM package_provenance').all().map(r => [r.version, r.status]), [['', 'absent'], ['', 'absent']]);
  assert.equal(objects.size, 2);
});

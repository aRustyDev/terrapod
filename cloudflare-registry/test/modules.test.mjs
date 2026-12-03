import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const tmp = await mkdtemp(join(tmpdir(), 'registry-modules-test-'));
const source = await readFile(join(dir, '../src/modules.ts'), 'utf8');
await writeFile(join(tmp, 'modules.ts'), source.replace("from './core'", "from './core.ts'"));
await writeFile(join(tmp, 'core.ts'), `
export class HttpError extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status; } }
export async function principal(request: Request) { const [id, role, labels] = (request.headers.get('authorization') || 'reader:read:{}').split('|'); return { id, role, labels: JSON.parse(labels || '{}') }; }
export async function downloadURL(_request: Request, _env: any, key: string) { return 'https://registry.example/artifacts/' + key + '?archive=tar.gz'; }
export async function stageBody(body: ReadableStream, bucket: any, key: string) { const bytes = new Uint8Array(await new Response(body).arrayBuffer()); bucket.objects.set(key, bytes); return { key, size: bytes.length, sha256: 'digest', etag: 'etag' }; }
`);
const { moduleRoutes } = await import(pathToFileURL(join(tmp, 'modules.ts')).href);
process.on('exit', () => { void rm(tmp, { recursive: true, force: true }); });

function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec(requireSQL);
  const objects = new Map();
  const failures = { afterInsert: false, beforeInsert: false, read: false };
  const env = { GRANT_KEY: 'a'.repeat(64), DB: { prepare(sql) { return { bind(...args) { return {
    async first() { if (failures.read && sql.includes('SELECT * FROM registry_module_versions')) throw new Error('read failed'); return db.prepare(sql).get(...args) ?? null; },
    async all() { return { results: db.prepare(sql).all(...args) }; },
    async run() { if (failures.beforeInsert && sql.includes('INSERT OR IGNORE INTO registry_module_versions')) throw new Error('write failed'); const changes = Number(db.prepare(sql).run(...args).changes); if (failures.afterInsert && sql.includes('INSERT OR IGNORE INTO registry_module_versions')) throw new Error('response lost'); return { meta: { changes } }; },
  }; }, async all() { return { results: db.prepare(sql).all() }; } }; } }, ARTIFACTS: { objects, async get(key) { const data = objects.get(key); return data ? { body: new Response(data).body } : null; }, async delete(key) { objects.delete(key); } } };
  const call = async (path, method = 'GET', body, auth = 'alice|write|{}') => {
    if (method === 'PUT' && typeof body === 'string') body = archive('main.tf', body);
    const req = new Request(`https://registry.example${path}`, { method, headers: { authorization: auth }, ...(body === undefined ? {} : { body }) });
    try { return await moduleRoutes(req, env); } catch (e) { return new Response(e.message, { status: e.status || 500 }); }
  };
  return { call, objects, failures, db };
}
function archive(name, content = 'x', type = '0') {
  const data = Buffer.from(content), header = Buffer.alloc(512);
  const field = (offset, length, value) => header.write(value, offset, length, 'ascii');
  field(0, 100, name); field(100, 8, '0000644\0'); field(108, 8, '0000000\0'); field(116, 8, '0000000\0');
  field(124, 12, data.length.toString(8).padStart(11, '0') + '\0'); field(136, 12, '00000000000\0');
  header.fill(32, 148, 156); field(156, 1, type); field(257, 6, 'ustar\0');
  const sum = header.reduce((a, b) => a + b, 0); field(148, 8, sum.toString(8).padStart(6, '0') + '\0 ');
  return gzipSync(Buffer.concat([header, data, Buffer.alloc((512 - data.length % 512) % 512), Buffer.alloc(1024)]));
}
const requireSQL = await readFile(join(dir, '../migrations/0010_modules.sql'), 'utf8') + await readFile(join(dir, '../migrations/0011_module_uploads.sql'), 'utf8');
const base = '/api/v1/registry-modules/private/default/vpc/aws';

test('direct publisher round trip, aliases, and immutable version', async () => {
  const { call, objects } = setup();
  const create = await call('/api/terrapod/v1/registry-modules', 'POST', JSON.stringify({ data: { attributes: { name: 'vpc', provider: 'aws', labels: { team: 'platform' } } } }));
  assert.equal(create.status, 201);
  assert.equal((await call(`${base}/versions/1.2.3/upload`, 'PUT', 'tarball')).status, 200);
  assert.equal((await call(`${base}/versions/1.2.3/upload`, 'PUT', 'changed')).status, 409);
  assert.equal(objects.size, 1);
  const list = await call('/api/tfe/v2/registry/modules/default/vpc/aws/versions');
  assert.deepEqual((await list.json()).modules[0].versions, [{ version: '1.2.3' }]);
  const download = await call('/api/v2/registry/modules/default/vpc/aws/1.2.3/download');
  assert.equal(download.status, 204);
  assert.match(download.headers.get('X-Terraform-Get'), /\.tar\.gz\?archive=tar\.gz$/);
  const metadata = await call(base);
  assert.equal((await metadata.json()).data.attributes['version-statuses'][0].status, 'uploaded');
});

test('label and owner restrictions prevent unauthorized access or publishing', async () => {
  const { call } = setup();
  await call('/api/v1/registry-modules', 'POST', JSON.stringify({ data: { attributes: { name: 'vpc', provider: 'aws', labels: { team: 'platform' } } } }));
  assert.equal((await call(base, 'GET', undefined, 'bob|read|{"team":"other"}')).status, 404);
  assert.equal((await call(`${base}/versions/1.0.0/upload`, 'PUT', 'x', 'bob|write|{}')).status, 403);
  assert.equal((await call(`${base}/versions/1.0.0/upload`, 'PUT', 'x', 'bob|write|{"team":"platform"}')).status, 200);
});


test('versions are ordered by semantic precedence', async () => {
  const { call } = setup();
  await call('/api/v1/registry-modules', 'POST', JSON.stringify({ data: { attributes: { name: 'vpc', provider: 'aws' } } }));
  for (const v of ['1.9.0', '1.10.0-rc.2', '1.10.0-rc.10', '1.10.0', '2.0.0']) assert.equal((await call(`${base}/versions/${v}/upload`, 'PUT', 'x')).status, 200);
  const list = await call('/api/v2/registry/modules/default/vpc/aws/versions');
  assert.deepEqual((await list.json()).modules[0].versions.map(v => v.version), ['2.0.0', '1.10.0', '1.10.0-rc.10', '1.10.0-rc.2', '1.9.0']);
});

test('a lost database response never deletes a committed object', async () => {
  const { call, objects, failures } = setup();
  await call('/api/v1/registry-modules', 'POST', JSON.stringify({ data: { attributes: { name: 'vpc', provider: 'aws' } } }));
  failures.afterInsert = true;
  assert.equal((await call(`${base}/versions/1.0.0/upload`, 'PUT', 'x')).status, 200);
  assert.equal(objects.size, 1);
  failures.read = true;
  assert.equal((await call(`${base}/versions/1.0.1/upload`, 'PUT', 'x')).status, 500);
  assert.equal(objects.size, 2);
  failures.read = false;
  const result = await call('/api/v2/registry/modules/default/vpc/aws/1.0.1/download');
  assert.equal(result.status, 204);
});

test('an uncertain uncommitted write retains its candidate', async () => {
  const { call, objects, failures } = setup();
  await call('/api/v2/registry-modules', 'POST', JSON.stringify({ data: { attributes: { name: 'vpc', provider: 'aws' } } }));
  failures.beforeInsert = true;
  assert.equal((await call(`${base}/versions/1.0.0/upload`, 'PUT', 'x')).status, 500);
  assert.equal(objects.size, 1);
});


test('rejects malformed, absolute, traversal and link tar archives before publication', async () => {
  const { call, objects } = setup();
  await call('/api/v1/registry-modules', 'POST', JSON.stringify({ data: { attributes: { name: 'vpc', provider: 'aws' } } }));
  for (const bad of [Buffer.from('not gzip'), archive('/absolute'), archive('../escape'), archive('dir/../../escape'), archive('linked', '', '2'), archive('hardlink', '', '1'), gzipSync(Buffer.from('truncated tar'))]) {
    assert.equal((await call(`${base}/versions/1.0.0/upload`, 'PUT', bad)).status, 400);
    assert.equal(objects.size, 0);
  }
  assert.equal((await call('/api/v2/registry/modules/default/vpc/aws/1.0.0/download')).status, 404);
  assert.equal((await call(`${base}/versions/1.0.0/upload`, 'PUT', archive('directory/main.tf'))).status, 200);
});

test('accepts Go archive/tar publisher format including PAX long paths', async () => {
  const { call } = setup();
  await call('/api/v1/registry-modules', 'POST', JSON.stringify({ data: { attributes: { name: 'vpc', provider: 'aws' } } }));
  const fixture = await readFile(join(dir, 'fixtures/go-publisher.tar.gz'));
  assert.equal((await call(`${base}/versions/1.0.0/upload`, 'PUT', fixture)).status, 200);
});


test('staged version uses signed receipt and finalizes only valid archive', async () => {
  const { call, objects } = setup();
  await call('/api/v1/registry-modules', 'POST', JSON.stringify({ data: { attributes: { name: 'vpc', provider: 'aws' } } }));
  const create = await call(`${base}/versions`, 'POST', JSON.stringify({ data: { attributes: { version: '1.0.0' } } }));
  assert.equal(create.status, 201);
  const data = (await create.json()).data;
  assert.equal(data.attributes.status, 'pending');
  const url = new URL(data.links.upload), receipt = url.pathname + url.search;
  assert.equal((await call(`${base}/versions`, 'POST', JSON.stringify({ data: { attributes: { version: '1.0.0' } } }))).status, 409);
  assert.equal((await call(url.pathname + '?expires=' + url.searchParams.get('expires') + '&signature=' + '0'.repeat(64), 'PUT', archive('main.tf'))).status, 404);
  assert.equal((await call(receipt, 'PUT', archive('../escape'))).status, 400);
  assert.equal(objects.size, 0);
  assert.equal((await call('/api/v2/registry/modules/default/vpc/aws/1.0.0/download')).status, 404);
  assert.equal((await call(receipt, 'PUT', archive('main.tf'))).status, 200);
  assert.equal((await call(receipt, 'PUT', archive('main.tf'))).status, 409);
  assert.equal((await call('/api/v2/registry/modules/default/vpc/aws/1.0.0/download')).status, 204);
});


test('accepts leading dot paths from tar -C source .', async () => {
  const { call } = setup();
  await call('/api/v1/registry-modules', 'POST', JSON.stringify({ data: { attributes: { name: 'vpc', provider: 'aws' } } }));
  assert.equal((await call(`${base}/versions/1.0.0/upload`, 'PUT', archive('./main.tf'))).status, 200);
  assert.equal((await call(`${base}/versions/1.0.1/upload`, 'PUT', archive('./', '', '5'))).status, 200);
  assert.equal((await call(`${base}/versions/1.0.2/upload`, 'PUT', archive('./../bad'))).status, 400);
  assert.equal((await call(`${base}/versions/1.0.2/upload`, 'PUT', archive('./C:/bad'))).status, 400);
});

test('expired unpublished reservations can be replaced', async () => {
  const { call, db } = setup();
  await call('/api/v1/registry-modules', 'POST', JSON.stringify({ data: { attributes: { name: 'vpc', provider: 'aws' } } }));
  const body = JSON.stringify({ data: { attributes: { version: '1.0.0' } } });
  const first = await (await call(`${base}/versions`, 'POST', body)).json();
  db.prepare('UPDATE registry_module_uploads SET expires = 1').run();
  const next = await call(`${base}/versions`, 'POST', body);
  assert.equal(next.status, 201);
  const receipt = new URL((await next.json()).data.links.upload);
  const old = new URL(first.data.links.upload);
  assert.equal((await call(old.pathname + old.search, 'PUT', archive('main.tf'))).status, 404);
  assert.equal((await call(receipt.pathname + receipt.search, 'PUT', archive('main.tf'))).status, 200);
  db.prepare('UPDATE registry_module_uploads SET expires = 1').run();
  assert.equal((await call(`${base}/versions`, 'POST', body)).status, 409);
});

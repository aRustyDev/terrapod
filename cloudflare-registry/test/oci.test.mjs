import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const root = resolve(import.meta.dirname, '..');
const dir = await mkdtemp(join(tmpdir(), 'oci-test-'));
await writeFile(join(dir, 'entry.ts'), `import { ociRoutes } from ${JSON.stringify(join(root, 'src/oci.ts'))};\nexport default {fetch: async (r, e) => await ociRoutes(r, e) || new Response('not found', {status:404})};`);
await build({entryPoints:[join(dir,'entry.ts')],outfile:join(dir,'worker.js'),bundle:true,format:'esm',platform:'neutral',external:['node:*']});
const tokenHash = createHash('sha256').update('secret').digest('hex');
const otherHash = createHash('sha256').update('other').digest('hex');
const mf = new Miniflare(convertV4MiniflareOptions({ modules:[{type:'ESModule',path:'oci.mjs',contents:await readFile(join(dir,'worker.js'),'utf8')}], compatibilityDate:'2026-11-25', compatibilityFlags:['nodejs_compat'], d1Databases:{DB:'oci-test'}, r2Buckets:{ARTIFACTS:'oci-artifacts',STAGING:'oci-staging'}, bindings:{AUTH_TOKENS:JSON.stringify({[tokenHash]:{id:'tester',role:'write'},[otherHash]:{id:'other',role:'write'}}),GRANT_KEY:'a'.repeat(64)} }));
const db = await mf.getD1Database('DB');
const migration = await readFile(join(root,'migrations/0020_oci.sql'),'utf8');
for (const statement of migration.split(';').map(s => s.trim()).filter(Boolean)) await db.prepare(statement).run();
after(async () => { await mf.dispose(); await rm(dir,{recursive:true,force:true}); });
const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const call = (path, method='GET', body, headers={}) => mf.dispatchFetch('https://registry.test'+path,{method,body,redirect:'manual',headers:{authorization:'Bearer secret',...headers}});

test('authenticated probe and resumable upload with repository isolation', async () => {
  const anonymous = await mf.dispatchFetch('https://registry.test/v2/');
  assert.equal(anonymous.status,401); assert.match(anonymous.headers.get('www-authenticate'),/^Basic/);
  const start = await call('/v2/team/image/blobs/uploads/','POST'); assert.equal(start.status,202);
  const location = start.headers.get('location');
  const part = await call(location,'PATCH','hello ',{'content-range':'0-5'}); assert.equal(part.status,202); assert.equal(part.headers.get('range'),'0-5');
  assert.equal((await call(location.replace('/team/image/','/other/image/'))).status,404);
  const status = await call(location); assert.equal(status.status,204); assert.equal(status.headers.get('range'),'0-5');
  const bad = await call(location,'PATCH','x',{'content-range':'0-0'}); assert.equal(bad.status,416);
  const sum = digest('hello world');
  const finish = await call(location+'?digest='+sum,'PUT','world',{'content-range':'6-10'}); assert.equal(finish.status,201);
  assert.equal((await call(location+'?digest='+sum,'PUT')).status,201);
  const head = await call('/v2/team/image/blobs/'+sum,'HEAD'); assert.equal(head.status,200); assert.equal(head.headers.get('content-length'),'11');
  const get = await call('/v2/team/image/blobs/'+sum); assert.equal(get.status,307); assert.match(get.headers.get('location'),/\/registry-objects\//);
});

test('digest mismatches are not published and retry can complete', async () => {
  const start = await call('/v2/retry/image/blobs/uploads/','POST'); const loc = start.headers.get('location');
  await call(loc,'PATCH','bytes');
  assert.equal((await call(loc+'?digest='+digest('wrong'),'PUT')).status,400);
  assert.equal((await call('/v2/retry/image/blobs/'+digest('wrong'),'HEAD')).status,404);
  assert.equal((await call(loc+'?digest='+digest('bytes'),'PUT')).status,201);
});

test('manifest admission validates dependencies and supports tags and referrers', async () => {
  const missing = digest('missing');
  const manifest = JSON.stringify({schemaVersion:2,config:{digest:missing},layers:[]});
  assert.equal((await call('/v2/team/image/manifests/latest','PUT',manifest)).status,404);
  const doc = JSON.stringify({schemaVersion:2,subject:{digest:digest('subject')},artifactType:'example/test'});
  const put = await call('/v2/team/image/manifests/latest','PUT',doc,{'content-type':'application/vnd.oci.image.manifest.v1+json'});
  assert.equal(put.status,201); assert.equal(put.headers.get('oci-subject'),digest('subject'));
  const get = await call('/v2/team/image/manifests/latest'); assert.equal(await get.text(),doc);
  const refs = await call('/v2/team/image/referrers/'+digest('subject')+'?artifactType=example/test');
  assert.equal((await refs.json()).manifests.length,1);
  assert.deepEqual((await (await call('/v2/team/image/tags/list')).json()).tags,['latest']);
});


test('repository ownership blocks cross-repository access and mounting', async () => {
  const bytes = 'private content'; const sum = digest(bytes);
  assert.equal((await call('/v2/private/source/blobs/uploads/?digest='+sum,'POST',bytes)).status,201);
  const other = { authorization:'Bearer other' };
  assert.equal((await mf.dispatchFetch('https://registry.test/v2/private/source/blobs/'+sum,{method:'HEAD',headers:other})).status,404);
  const mount = await mf.dispatchFetch('https://registry.test/v2/other/target/blobs/uploads/?mount='+sum+'&from=private/source',{method:'POST',headers:other});
  assert.equal(mount.status,202);
  assert.equal((await mf.dispatchFetch('https://registry.test/v2/other/target/blobs/'+sum,{method:'HEAD',headers:other})).status,404);
});

test('competing appends cannot both advance the same offset', async () => {
  const start = await call('/v2/race/image/blobs/uploads/','POST'); const loc = start.headers.get('location');
  const results = await Promise.all([call(loc,'PATCH','a',{'content-range':'0-0'}),call(loc,'PATCH','b',{'content-range':'0-0'})]);
  assert.deepEqual(results.map(r => r.status).sort(),[202,416]);
  const status = await call(loc); assert.equal(status.headers.get('range'),'0-0');
});

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

import { workerNodeBanner } from './worker.mjs';

const root = resolve(import.meta.dirname, '..');
const dir = await mkdtemp(join(tmpdir(), 'oci-test-'));
await writeFile(join(dir, 'entry.ts'), `import { ociRoutes } from ${JSON.stringify(join(root, 'src/oci.ts'))}; import { objectRoute } from ${JSON.stringify(join(root, 'src/core.ts'))};\nexport default {fetch: async (r, e) => await ociRoutes(r, e) || await objectRoute(r, e) || new Response('not found', {status:404})};`);
await build({entryPoints:[join(dir,'entry.ts')],outfile:join(dir,'worker.js'),bundle:true,format:'esm',platform:'node',banner:workerNodeBanner,external:['node:*']});
const tokenHash = createHash('sha256').update('secret').digest('hex');
const otherHash = createHash('sha256').update('other').digest('hex');
const mf = new Miniflare(convertV4MiniflareOptions({ modules:[{type:'ESModule',path:'oci.mjs',contents:await readFile(join(dir,'worker.js'),'utf8')}], compatibilityDate:'2026-11-25', compatibilityFlags:['nodejs_compat'], d1Databases:{DB:'oci-test'}, r2Buckets:{ARTIFACTS:'oci-artifacts',STAGING:'oci-staging'}, bindings:{AUTH_TOKENS:JSON.stringify({[tokenHash]:{id:'tester',role:'write'},[otherHash]:{id:'other',role:'write'}}),GRANT_KEY:'a'.repeat(64)} }));
const db = await mf.getD1Database('DB');
const migration = (await Promise.all(['0020_oci.sql','0021_oci_mirrors.sql','0022_oci_tag_refresh.sql','0023_oci_tag_ttl.sql','0024_oci_attestations.sql','0025_oci_attestation_coverage.sql'].map(name => readFile(join(root,'migrations',name),'utf8')))).join('\n');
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
  const manifest = JSON.stringify({schemaVersion:2,config:{digest:missing,size:7,mediaType:'application/octet-stream'},layers:[]});
  assert.equal((await call('/v2/team/image/manifests/latest','PUT',manifest,{'content-type':'application/vnd.oci.image.manifest.v1+json'})).status,404);
  const doc = JSON.stringify({schemaVersion:2,manifests:[],subject:{digest:digest('subject')},artifactType:'example/test'});
  const put = await call('/v2/team/image/manifests/latest','PUT',doc,{'content-type':'application/vnd.oci.image.index.v1+json'});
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


test('sealed restart resumes and serves a 256 MiB verified blob', {timeout: 240000}, async () => {
  let upstreamCalls = 0;
  const persistence = join(dir, 'restart-state');
  const source = await readFile(join(dir, 'worker.js'), 'utf8');
  const opts = { modules:[{type:'ESModule',path:'restart.mjs',contents:source}], compatibilityDate:'2026-11-25', compatibilityFlags:['nodejs_compat'], resourcePersistencePath:persistence, d1Databases:{DB:'restart-db'}, r2Buckets:{ARTIFACTS:'restart-artifacts',STAGING:'restart-staging'}, bindings:{AUTH_TOKENS:JSON.stringify({[tokenHash]:{id:'tester',role:'write'}}),GRANT_KEY:'a'.repeat(64),CACHE_ONLY:'true',UPSTREAMS:'https://fixtures.example'}, outboundService: () => { upstreamCalls++; return new Response('denied', {status:503}); } };
  const startWorker = () => new Miniflare(convertV4MiniflareOptions(opts));
  let worker = startWorker();
  const send = (path, method='GET', body, headers={}) => worker.dispatchFetch('https://registry.test'+path,{method,body,redirect:'manual',headers:{authorization:'Bearer secret',...headers}});
  try {
    const database = await worker.getD1Database('DB');
    for (const statement of migration.split(';').map(s => s.trim()).filter(Boolean)) await database.prepare(statement).run();
    const start = await send('/v2/sealed/image/blobs/uploads/','POST'); assert.equal(start.status,202);
    const loc = start.headers.get('location');
    const chunk = Buffer.alloc(8 * 1024 * 1024, 0x5a);
    const hash = createHash('sha256');
    for (let i=0; i<32; i++) {
      if (i === 16) {
        await worker.dispose(); worker = startWorker();
        const status = await send(loc); assert.equal(status.status,204); assert.equal(status.headers.get('range'),`0-${i*chunk.length-1}`);
      }
      hash.update(chunk);
      const part = await send(loc,'PATCH',chunk,{'content-range':`${i*chunk.length}-${(i+1)*chunk.length-1}`});
      assert.equal(part.status,202,await part.text());
    }
    const expected = `sha256:${hash.digest('hex')}`;
    const completed = await send(`${loc}?digest=${expected}`,'PUT'); assert.equal(completed.status,201,await completed.text());
    await worker.dispose(); worker = startWorker();
    const receipt = await send(`${loc}?digest=${expected}`,'PUT'); assert.equal(receipt.status,201);
    const head = await send(`/v2/sealed/image/blobs/${expected}`,'HEAD'); assert.equal(head.status,200); assert.equal(head.headers.get('content-length'),String(256*1024*1024));
    const redirect = await send(`/v2/sealed/image/blobs/${expected}`); assert.equal(redirect.status,307);
    const downloaded = await worker.dispatchFetch(redirect.headers.get('location')); assert.equal(downloaded.status,200);
    const verify = createHash('sha256'); let size=0;
    for await (const bytes of downloaded.body) { verify.update(bytes); size += bytes.length; }
    assert.equal(size,256*1024*1024); assert.equal(`sha256:${verify.digest('hex')}`,expected);
    assert.equal(upstreamCalls,0);
  } finally { await worker.dispose(); }
});


test('manifest validation checks shape, descriptor kind, and size', async () => {
  const base = '/v2/validation/image';
  const empty = await call(base+'/manifests/bad','PUT','{}',{'content-type':'application/vnd.oci.image.manifest.v1+json'});
  assert.equal(empty.status,400);
  const content = 'blob'; const sum = digest(content);
  assert.equal((await call(base+'/blobs/uploads/?digest='+sum,'POST',content)).status,201);
  const manifest = (size) => JSON.stringify({schemaVersion:2,config:{digest:sum,size,mediaType:'application/octet-stream'},layers:[]});
  assert.equal((await call(base+'/manifests/badsize','PUT',manifest(999),{'content-type':'application/vnd.oci.image.manifest.v1+json'})).status,404);
  const valid = await call(base+'/manifests/good','PUT',manifest(content.length),{'content-type':'application/vnd.oci.image.manifest.v1+json'});
  assert.equal(valid.status,201);
  const index = JSON.stringify({schemaVersion:2,manifests:[{digest:sum,size:content.length,mediaType:'application/vnd.oci.image.manifest.v1+json'}]});
  assert.equal((await call(base+'/manifests/index','PUT',index,{'content-type':'application/vnd.oci.image.index.v1+json'})).status,404);
  const id = valid.headers.get('docker-content-digest');
  const asBlob = JSON.stringify({schemaVersion:2,config:{digest:id,size:Buffer.byteLength(manifest(content.length)),mediaType:'application/octet-stream'},layers:[]});
  assert.equal((await call(base+'/manifests/wrongkind','PUT',asBlob,{'content-type':'application/vnd.oci.image.manifest.v1+json'})).status,404);
});

test('terminal upload chunks are reclaimed', async () => {
  const start = await call('/v2/cleanup/image/blobs/uploads/','POST');
  const loc = start.headers.get('location'); const id = loc.split('/').at(-1);
  assert.equal((await call(loc,'PATCH','payload')).status,202);
  assert.equal((await call(loc+'?digest='+digest('payload'),'PUT')).status,201);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM oci_chunks WHERE upload_id=?').bind(id).first()).n,0);
  const cancelled = await call('/v2/cleanup/image/blobs/uploads/','POST');
  const cancelLoc = cancelled.headers.get('location'); const cancelId = cancelLoc.split('/').at(-1);
  assert.equal((await call(cancelLoc,'PATCH','partial')).status,202);
  assert.equal((await call(cancelLoc,'DELETE')).status,204);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM oci_chunks WHERE upload_id=?').bind(cancelId).first()).n,0);
});

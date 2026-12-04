import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { authorization, workerFixture } from './worker.mjs';
const digest = b => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const media = 'application/vnd.oci.image.manifest.v1+json';
const config = Buffer.from('synthetic config'), layer = Buffer.from('synthetic layer');
const descriptor = b => ({digest:digest(b),size:b.length,mediaType:'application/octet-stream'});
const manifest = Buffer.from(JSON.stringify({schemaVersion:2,mediaType:media,config:descriptor(config),layers:[descriptor(layer)]}));
const manifestDigest = digest(manifest), path = `/v2/registry.example/team/image/manifests/${manifestDigest}`;
test('upstream image is verified before admission and cached for readers', async t => {
  let calls = 0;
  const upstream = request => {
    calls++;
    const url = new URL(request.url); assert.equal(url.origin,'https://registry.example'); assert.equal(request.headers.get('authorization'),null);
    if (url.pathname === `/v2/team/image/manifests/${manifestDigest}`) return new Response(manifest,{headers:{'content-type':media}});
    if (url.pathname === `/v2/team/image/blobs/${digest(config)}`) return new Response(config);
    if (url.pathname === `/v2/team/image/blobs/${digest(layer)}`) return new Response(layer);
    return new Response('missing',{status:404});
  };
  const {mf,db} = await workerFixture({bindings:{CACHE_ONLY:'false',UPSTREAMS:'https://registry.example',OCI_UPSTREAMS:'https://registry.example'},serviceBindings:{UPSTREAM:upstream}});
  t.after(() => mf.dispose());
  const pull = (p,method='GET',role='reader') => mf.dispatchFetch('https://test'+p,{method,headers:authorization(role),redirect:'manual'});
  assert.equal((await pull(path,'HEAD')).status,200); assert.equal(calls,3);
  const get = await pull(path); assert.equal(get.status,200); assert.deepEqual(Buffer.from(await get.arrayBuffer()),manifest); assert.equal(calls,3);
  const blob = await pull(`/v2/registry.example/team/image/blobs/${digest(layer)}`); assert.equal(blob.status,307);
  const body = await mf.dispatchFetch(blob.headers.get('location')); assert.deepEqual(Buffer.from(await body.arrayBuffer()),layer);
  assert.equal((await pull(path,'DELETE','admin')).status,404);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM oci_blobs').first()).n,2);
  assert.equal((await pull(`/v2/other.example/team/image/manifests/${manifestDigest}`)).status,404); assert.equal(calls,3);
});
test('sealed miss never calls upstream; corrupt blobs and redirects are not admitted', async t => {
  let calls = 0;
  const f0 = await workerFixture({bindings:{CACHE_ONLY:'true',UPSTREAMS:'https://registry.example',OCI_UPSTREAMS:'https://registry.example'},serviceBindings:{UPSTREAM:() => {calls++; return new Response('bad');}}});
  t.after(() => f0.mf.dispose());
  assert.equal((await f0.mf.dispatchFetch('https://test'+path,{headers:authorization('reader')})).status,404); assert.equal(calls,0);
  for (const mode of ['corrupt','redirect']) {
    const f = await workerFixture({bindings:{CACHE_ONLY:'false',UPSTREAMS:'https://registry.example',OCI_UPSTREAMS:'https://registry.example'},serviceBindings:{UPSTREAM:req => {
      const url = new URL(req.url);
      if (url.pathname.includes('/manifests/')) return new Response(manifest,{headers:{'content-type':media}});
      if (mode === 'redirect') return new Response(null,{status:302,headers:{location:'https://attacker.example/'}});
      return new Response('incorrect');
    }}});
    try {
      const result = await f.mf.dispatchFetch('https://test'+path,{headers:authorization('reader')}); assert.equal(result.status,400);
      assert.equal((await f.db.prepare('SELECT count(*) AS n FROM oci_manifests').first()).n,0);
      assert.equal((await f.db.prepare('SELECT count(*) AS n FROM oci_blobs').first()).n,0);
      assert.equal((await f.artifacts.list()).objects.length,0);
    } finally { await f.mf.dispose(); }
  }
});

test('mutable tags resolve verified images and retain cached content during upstream failure', async t => {
  const layer2 = Buffer.from('new layer');
  const manifest2 = Buffer.from(JSON.stringify({schemaVersion:2,mediaType:media,config:descriptor(config),layers:[descriptor(layer2)]}));
  let current = manifest, failUpstream = false, calls = 0;
  const upstream = req => {
    calls++; const part = new URL(req.url).pathname.split('/').at(-1);
    if (failUpstream) return new Response('offline',{status:503});
    if (part === 'latest') return new Response(current,{headers:{'content-type':media,'docker-content-digest':digest(current)}});
    if (part === digest(manifest)) return new Response(manifest,{headers:{'content-type':media}});
    if (part === digest(manifest2)) return new Response(manifest2,{headers:{'content-type':media}});
    if (part === digest(config)) return new Response(config);
    if (part === digest(layer)) return new Response(layer);
    if (part === digest(layer2)) return new Response(layer2);
    return new Response('missing',{status:404});
  };
  const {mf,db} = await workerFixture({bindings:{CACHE_ONLY:'false',UPSTREAMS:'https://registry.example',OCI_UPSTREAMS:'https://registry.example'},serviceBindings:{UPSTREAM:upstream}});
  t.after(() => mf.dispose());
  const pull = () => mf.dispatchFetch('https://test/v2/registry.example/team/image/manifests/latest',{headers:authorization('reader')});
  let result = await pull(); assert.equal(result.status,200); assert.equal(result.headers.get('docker-content-digest'),digest(manifest));
  const before = calls; result = await pull(); assert.equal(result.status,200); assert.equal(calls,before);
  current = manifest2; await db.prepare('UPDATE oci_mirror_tag_refreshes SET checked_at=0').run(); result = await pull(); assert.equal(result.status,200); assert.equal(result.headers.get('docker-content-digest'),digest(manifest2));
  failUpstream = true; await db.prepare('UPDATE oci_mirror_tag_refreshes SET checked_at=0').run(); result = await pull(); assert.equal(result.status,200); assert.equal(result.headers.get('docker-content-digest'),digest(manifest2));
  assert.equal((await db.prepare('SELECT digest FROM oci_tags WHERE repository=? AND tag=?').bind('registry.example/team/image','latest').first()).digest,digest(manifest2));
  assert.ok(calls >= 8);
});

test('OCI index tags admit a recursively verified closure atomically', async t => {
  const indexMedia = 'application/vnd.oci.image.index.v1+json';
  const index = Buffer.from(JSON.stringify({schemaVersion:2,mediaType:indexMedia,manifests:[{digest:manifestDigest,size:manifest.length,mediaType:media,platform:{os:'linux',architecture:'amd64'}}]}));
  let corrupt = false, calls = 0;
  const upstream = req => {
    calls++; const part = new URL(req.url).pathname.split('/').at(-1);
    if (part === 'multi' || part === digest(index)) return new Response(index,{headers:{'content-type':indexMedia}});
    if (part === manifestDigest) return new Response(manifest,{headers:{'content-type':media}});
    if (part === digest(config)) return new Response(config);
    if (part === digest(layer)) return new Response(corrupt ? 'corrupted' : layer);
    return new Response('missing',{status:404});
  };
  const options = {bindings:{CACHE_ONLY:'false',UPSTREAMS:'https://registry.example',OCI_UPSTREAMS:'https://registry.example'},serviceBindings:{UPSTREAM:upstream}};
  const first = await workerFixture(options); t.after(() => first.mf.dispose());
  const pull = (mf, p) => mf.dispatchFetch('https://test'+p,{headers:authorization('reader')});
  const rootPath = '/v2/registry.example/team/image/manifests/multi';
  let result = await pull(first.mf,rootPath); assert.equal(result.status,200); assert.equal(result.headers.get('docker-content-digest'),digest(index));
  result = await pull(first.mf,path); assert.equal(result.status,200); assert.deepEqual(Buffer.from(await result.arrayBuffer()),manifest);
  assert.equal((await first.db.prepare('SELECT count(*) AS n FROM oci_manifests').first()).n,2);
  assert.equal((await first.db.prepare('SELECT count(*) AS n FROM oci_blobs').first()).n,2);
  corrupt = true;
  const second = await workerFixture(options); t.after(() => second.mf.dispose());
  result = await pull(second.mf,rootPath); assert.equal(result.status,400);
  assert.equal((await second.db.prepare('SELECT count(*) AS n FROM oci_manifests').first()).n,0);
  assert.equal((await second.db.prepare('SELECT count(*) AS n FROM oci_blobs').first()).n,0);
  assert.equal((await second.artifacts.list()).objects.length,0);
  assert.ok(calls >= 9);
});

test('older concurrent tag lookup cannot replace newer verified content', async t => {
  const next = Buffer.from(JSON.stringify({schemaVersion:2,mediaType:media,config:descriptor(config),layers:[]}));
  let release, started;
  const paused = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  let tagRequests = 0;
  const upstream = async req => {
    const part = new URL(req.url).pathname.split('/').at(-1);
    if (part === 'race') {
      tagRequests++;
      if (tagRequests === 1) { started(); await paused; return new Response(manifest,{headers:{'content-type':media}}); }
      return new Response(next,{headers:{'content-type':media}});
    }
    if (part === manifestDigest) return new Response(manifest,{headers:{'content-type':media}});
    if (part === digest(next)) return new Response(next,{headers:{'content-type':media}});
    if (part === digest(config)) return new Response(config);
    if (part === digest(layer)) return new Response(layer);
    return new Response('missing',{status:404});
  };
  const {mf,db} = await workerFixture({bindings:{CACHE_ONLY:'false',UPSTREAMS:'https://registry.example',OCI_UPSTREAMS:'https://registry.example'},serviceBindings:{UPSTREAM:upstream}});
  t.after(() => { release(); return mf.dispose(); });
  const pull = () => mf.dispatchFetch('https://test/v2/registry.example/team/image/manifests/race',{headers:authorization('reader')});
  const older = pull(); await entered;
  const newer = await pull(); assert.equal(newer.status,200); assert.equal(newer.headers.get('docker-content-digest'),digest(next));
  release(); const oldResult = await older; assert.equal(oldResult.status,200);
  assert.equal((await db.prepare('SELECT digest FROM oci_tags WHERE repository=? AND tag=?').bind('registry.example/team/image','race').first()).digest,digest(next));
});

test('recursive closure caps aggregate manifest bytes and publishes nothing', async t => {
  const indexMedia = 'application/vnd.oci.image.index.v1+json';
  const imageWithPadding = Buffer.from(JSON.stringify({schemaVersion:2,mediaType:media,config:descriptor(config),layers:[],padding:'x'.repeat(3*1024*1024)}));
  const inner = Buffer.from(JSON.stringify({schemaVersion:2,mediaType:indexMedia,manifests:[{digest:digest(imageWithPadding),size:imageWithPadding.length,mediaType:media}],padding:'x'.repeat(3*1024*1024)}));
  const outer = Buffer.from(JSON.stringify({schemaVersion:2,mediaType:indexMedia,manifests:[{digest:digest(inner),size:inner.length,mediaType:indexMedia}],padding:'x'.repeat(3*1024*1024)}));
  const docs = new Map([[digest(outer),[outer,indexMedia]],[digest(inner),[inner,indexMedia]],[digest(imageWithPadding),[imageWithPadding,media]]]);
  const {mf,db,artifacts} = await workerFixture({bindings:{CACHE_ONLY:'false',UPSTREAMS:'https://registry.example',OCI_UPSTREAMS:'https://registry.example'},serviceBindings:{UPSTREAM:req => {
    const part = new URL(req.url).pathname.split('/').at(-1); const doc = docs.get(part);
    if (doc) return new Response(doc[0],{headers:{'content-type':doc[1]}});
    if (part === digest(config)) return new Response(config);
    return new Response('missing',{status:404});
  }}}); t.after(() => mf.dispose());
  const result = await mf.dispatchFetch('https://test/v2/registry.example/team/image/manifests/'+digest(outer),{headers:authorization('reader')});
  assert.equal(result.status,400); assert.equal((await db.prepare('SELECT count(*) AS n FROM oci_manifests').first()).n,0);
  assert.equal((await db.prepare('SELECT count(*) AS n FROM oci_blobs').first()).n,0); assert.equal((await artifacts.list()).objects.length,0);
});

test('oversized mirror annotations are rejected before publication', async t => {
  const annotated = Buffer.from(JSON.stringify({schemaVersion:2,mediaType:media,config:descriptor(config),layers:[],annotations:{large:'x'.repeat(16384)}}));
  const {mf,db} = await workerFixture({bindings:{CACHE_ONLY:'false',UPSTREAMS:'https://registry.example',OCI_UPSTREAMS:'https://registry.example'},serviceBindings:{UPSTREAM:() => new Response(annotated,{headers:{'content-type':media}})}});
  t.after(() => mf.dispose());
  const result = await mf.dispatchFetch('https://test/v2/registry.example/team/image/manifests/'+digest(annotated),{headers:authorization('reader')});
  assert.equal(result.status,400); assert.equal((await db.prepare('SELECT count(*) AS n FROM oci_manifests').first()).n,0);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { authorization, workerFixture } from './worker.mjs';
const media = 'application/vnd.oci.image.manifest.v1+json';
const hash = b => 'sha256:'+createHash('sha256').update(b).digest('hex');
const config = Buffer.from('config');
const manifest = Buffer.from(JSON.stringify({schemaVersion:2,mediaType:media,config:{digest:hash(config),size:config.length,mediaType:'application/octet-stream'},layers:[]}));
const path = '/v2/registry.example/team/image/manifests/'+hash(manifest);
const authConfig = { 'https://registry.example': {username:'reg-user',password:'reg-secret',realms:{'https://auth.example/token':{service:'registry.example',username:'realm-user',password:'realm-secret'}},redirectOrigins:['https://cdn.example']} };
const bind = {CACHE_ONLY:'false',UPSTREAMS:'https://registry.example,https://auth.example,https://cdn.example',OCI_UPSTREAMS:'https://registry.example',OCI_UPSTREAM_AUTH:JSON.stringify(authConfig)};
const basic = (a,b) => 'Basic '+Buffer.from(`${a}:${b}`).toString('base64');

test('Basic credentials are scoped to the registry, never redirect destinations', async t => {
  const seen=[];
  const {mf} = await workerFixture({bindings:bind,serviceBindings:{UPSTREAM:req => {
    const url = new URL(req.url); const auth = req.headers.get('authorization'); seen.push([url.origin,auth]);
    if (url.origin === 'https://cdn.example') { assert.equal(auth,null); return new Response(config); }
    if (!auth) return new Response(null,{status:401,headers:{'www-authenticate':'Basic realm="registry"'}});
    assert.equal(auth,basic('reg-user','reg-secret'));
    if (url.pathname.includes('/manifests/')) return new Response(manifest,{headers:{'content-type':media}});
    return new Response(null,{status:307,headers:{location:'https://cdn.example/object'}});
  }}}); t.after(() => mf.dispose());
  assert.equal((await mf.dispatchFetch('https://test'+path,{headers:authorization('reader')})).status,200);
  assert.ok(seen.some(([origin]) => origin === 'https://cdn.example'));
});

test('Bearer realm uses separately scoped credentials and pull-only repository scope', async t => {
  const seen=[];
  const {mf} = await workerFixture({bindings:bind,serviceBindings:{UPSTREAM:req => {
    const url = new URL(req.url); const auth = req.headers.get('authorization'); seen.push([url.origin,auth]);
    if (url.origin === 'https://auth.example') {
      assert.equal(auth,basic('realm-user','realm-secret')); assert.equal(url.searchParams.get('scope'),'repository:team/image:pull');
      assert.equal(url.searchParams.get('service'),'registry.example'); return Response.json({token:'scoped-token'});
    }
    if (!auth) return new Response(null,{status:401,headers:{'www-authenticate':'Bearer realm="https://auth.example/token",service="registry.example",scope="repository:other:push"'}});
    assert.equal(auth,'Bearer scoped-token');
    return url.pathname.includes('/manifests/') ? new Response(manifest,{headers:{'content-type':media}}) : new Response(config);
  }}}); t.after(() => mf.dispose());
  assert.equal((await mf.dispatchFetch('https://test'+path,{headers:authorization('reader')})).status,200);
  assert.ok(seen.some(([origin,auth]) => origin === 'https://auth.example' && auth === basic('realm-user','realm-secret')));
  assert.ok(!seen.some(([origin,auth]) => origin === 'https://auth.example' && auth === basic('reg-user','reg-secret')));
});

test('unapproved realm, redirect and sealed requests never send credentials to them', async t => {
  for (const mode of ['realm','redirect','sealed']) {
    let calls=0; const destinations=[];
    const {mf,db} = await workerFixture({bindings:{...bind,...(mode==='sealed'?{CACHE_ONLY:'true'}:{})},serviceBindings:{UPSTREAM:req => {
      calls++; const url = new URL(req.url); destinations.push(url.origin);
      if (mode === 'realm') return new Response(null,{status:401,headers:{'www-authenticate':'Bearer realm="https://attacker.example/token"'}});
      return new Response(null,{status:302,headers:{location:'https://attacker.example/file'}});
    }}});
    try {
      const result = await mf.dispatchFetch('https://test'+path,{headers:authorization('reader')});
      assert.equal(result.status,mode==='sealed'?404:400); assert.ok(!destinations.includes('https://attacker.example'));
      if (mode==='sealed') assert.equal(calls,0);
      assert.equal((await db.prepare('SELECT count(*) AS n FROM oci_manifests').first()).n,0);
    } finally { await mf.dispose(); }
  }
});

test('Bearer service must exactly match the configured realm service', async () => {
  for (const service of ['different.example', null]) {
    let realmCalls = 0;
    const {mf,db} = await workerFixture({bindings:bind,serviceBindings:{UPSTREAM:req => {
      const url = new URL(req.url);
      if (url.origin === 'https://auth.example') { realmCalls++; return Response.json({token:'bad'}); }
      return new Response('discard this challenge',{status:401,headers:{'www-authenticate':`Bearer realm="https://auth.example/token"${service ? `,service="${service}"` : ''}`}});
    }}});
    try {
      const response = await mf.dispatchFetch('https://test'+path,{headers:authorization('reader')});
      assert.equal(response.status,400); assert.equal(realmCalls,0);
      assert.equal((await db.prepare('SELECT count(*) AS n FROM oci_manifests').first()).n,0);
    } finally { await mf.dispose(); }
  }
});

test('relative redirects resolve against the preceding redirect URL', async t => {
  const paths=[];
  const {mf} = await workerFixture({bindings:bind,serviceBindings:{UPSTREAM:req => {
    const url = new URL(req.url); const auth = req.headers.get('authorization');
    if (url.origin === 'https://registry.example') {
      if (!auth) return new Response('discard challenge',{status:401,headers:{'www-authenticate':'Basic realm="registry"'}});
      if (url.pathname.includes('/manifests/')) return new Response(manifest,{headers:{'content-type':media}});
      return new Response('discard redirect',{status:302,headers:{location:'https://cdn.example/dir/first'}});
    }
    assert.equal(auth,null); paths.push(url.pathname);
    if (url.pathname === '/dir/first') return new Response('discard next redirect',{status:302,headers:{location:'../object'}});
    if (url.pathname === '/object') return new Response(config);
    return new Response('wrong path',{status:404});
  }}}); t.after(() => mf.dispose());
  assert.equal((await mf.dispatchFetch('https://test'+path,{headers:authorization('reader')})).status,200);
  assert.deepEqual(paths,['/dir/first','/object']);
});

test('discarded challenge and redirect response bodies are cancelled', async t => {
  const {mf} = await workerFixture({entry:'test/oci-upstream-worker.ts'}); t.after(() => mf.dispose());
  const response = await mf.dispatchFetch('https://test/cancellation');
  assert.deepEqual(await response.json(),{status:200,cancelled:['challenge','redirect']});
});

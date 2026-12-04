import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authorization, workerFixture } from './worker.mjs';
const path = '/v2/registry.example/team/image/manifests/latest';
const binding = {CACHE_ONLY:'false',UPSTREAMS:'https://registry.example,https://auth.example',OCI_UPSTREAMS:'https://registry.example',OCI_UPSTREAM_AUTH:JSON.stringify({'https://registry.example':{realms:{'https://auth.example/token':{service:'registry.example'}}}})};

test('OCI tag reports bounded status, safe media category and retry seconds', async t => {
  const {mf} = await workerFixture({bindings:binding,serviceBindings:{UPSTREAM:() => new Response('secret upstream body',{status:429,headers:{'content-type':'application/json; charset=utf-8','retry-after':'120','x-secret':'private-value'}})}}); t.after(() => mf.dispose());
  const response = await mf.dispatchFetch('https://test'+path,{headers:authorization('reader')});
  assert.equal(response.status,400);
  assert.deepEqual(await response.json(),{errors:[{code:'UNSUPPORTED',message:'upstream request failed or returned an unsupported media type',detail:{stage:'tag',upstream_status:429,media_type:'json',retry_after_seconds:120}}]});
});

test('OCI diagnostics never echo attacker-controlled headers, body, or URL', async t => {
  for (const type of ['application/x-private-secret','__proto__']) {
    const {mf} = await workerFixture({bindings:binding,serviceBindings:{UPSTREAM:() => new Response('private-body-token',{status:403,headers:{'content-type':type,'retry-after':'private-retry-token','location':'https://secret.example/signed?token=private-url-token'}})}});
    try {
      const response = await mf.dispatchFetch('https://test'+path,{headers:authorization('reader')});
      const text = await response.text(); const result = JSON.parse(text);
      assert.deepEqual(result.errors[0].detail,{stage:'tag',upstream_status:403,media_type:'other'});
      assert.doesNotMatch(text,/private|secret\.example|signed|token=/);
    } finally { await mf.dispose(); }
  }
});

test('OCI auth token rejection reports only bounded token response diagnostics', async t => {
  const {mf} = await workerFixture({bindings:binding,serviceBindings:{UPSTREAM:req => {
    if (new URL(req.url).origin === 'https://auth.example') return new Response('private token response',{status:429,headers:{'content-type':'text/html','retry-after':'3600'}});
    return new Response(null,{status:401,headers:{'www-authenticate':'Bearer realm="https://auth.example/token",service="registry.example"'}});
  }}}); t.after(() => mf.dispose());
  const response = await mf.dispatchFetch('https://test'+path,{headers:authorization('reader')});
  assert.equal(response.status,400); const result = await response.json();
  assert.deepEqual(result.errors[0].detail,{stage:'token',upstream_status:429,media_type:'html',retry_after_seconds:3600});
});

test('unsupported success media type and unbounded retry value are classified', async t => {
  const {mf} = await workerFixture({bindings:binding,serviceBindings:{UPSTREAM:() => new Response('private data',{status:200,headers:{'content-type':'application/vnd.docker.distribution.manifest.v2+json','retry-after':'999999999'}})}}); t.after(() => mf.dispose());
  const response = await mf.dispatchFetch('https://test'+path,{headers:authorization('reader')});
  assert.equal(response.status,400); const result = await response.json();
  assert.deepEqual(result.errors[0].detail,{stage:'tag',upstream_status:200,media_type:'docker-image'});
});

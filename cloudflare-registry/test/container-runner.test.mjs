import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workerFixture } from './worker.mjs';

const origin = 'https://registry.example';

async function setup(t) {
  const requests = [];
  const fixture = { sealed: true, target: `${origin}/registry-objects/opaque?signature=test` };
  const { mf } = await workerFixture({
    entry: 'test/container-runner-worker.ts',
    bindings: { REGISTRY_ORIGIN: origin, REGISTRY_READER: 'reader-secret', RUNNER_CHECK_KEY: 'runner-secret' },
    serviceBindings: { TEST_UPSTREAM: request => {
      const url = new URL(request.url);
      requests.push({ origin: url.origin, path: url.pathname, authorization: request.headers.get('authorization') });
      if (url.pathname === '/healthz') return Response.json({ ready: true, sealed: fixture.sealed });
      if (url.pathname.endsWith('/sha256sums')) return new Response('manifest');
      if (url.pathname.endsWith('/sha256sums.sig')) return new Response('signature');
      if (url.pathname.endsWith('/linux/amd64')) return Response.redirect(fixture.target, 302);
      return new Response('zip', { headers: { 'Content-Length': '3' } });
    } },
  });
  t.after(() => mf.dispose());
  return {
    requests, fixture,
    post: (path, token = 'runner-secret') => mf.dispatchFetch(`https://runner.example/${path}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}` },
    }),
  };
}

test('runner streams only the selected stock release and keeps credentials outside the container', async t => {
  const { post, requests } = await setup(t);
  const result = await post('terraform');
  assert.equal(result.status, 200);
  const { prefix, bytes, authorization } = await result.json();
  assert.equal(authorization, null);
  assert.equal(prefix.version, '1.14.9');
  assert.equal(prefix.tool, 'terraform');
  assert.equal(prefix.bytes, 3);
  assert.equal(Buffer.from(prefix.manifest, 'base64').toString(), 'manifest');
  assert.equal(Buffer.from(prefix.signature, 'base64').toString(), 'signature');
  assert.equal(bytes, 'zip');
  assert.equal(requests.length, 5);
  assert.equal(requests.find(r => r.path.startsWith('/registry-objects/')).authorization, null);
  assert.ok(requests.filter(r => r.path.includes('binary-cache')).every(r => r.authorization === 'Bearer reader-secret'));
});

test('runner rejects unauthorized requests, open caches and off-origin grants', async t => {
  const { post, requests, fixture } = await setup(t);
  assert.equal((await post('tofu', 'reader-secret')).status, 401);
  assert.equal((await post('custom')).status, 404);
  assert.equal(requests.length, 0);
  fixture.sealed = false;
  assert.equal((await post('tofu')).status, 503);
  assert.deepEqual(requests.map(r => r.path), ['/healthz']);
  fixture.sealed = true;
  fixture.target = 'https://other.example/registry-objects/opaque';
  assert.equal((await post('tofu')).status, 502);
  assert.ok(requests.every(r => r.origin === origin));
});

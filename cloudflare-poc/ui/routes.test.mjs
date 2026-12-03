import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { routesToControl, dispatch } from './routes.mjs';

test('service routes are separated from browser pages', () => {
  for (const path of ['/api/v1/auth', '/api', '/oauth/authorize', '/.well-known/terraform.json', '/v1/x', '/v2/', '/login?cli_state=abc']) {
    assert.equal(routesToControl(new URL(path, 'https://fixture.invalid')), true, path);
  }
  for (const path of ['/', '/login', '/auth/callback', '/api-docs', '/oauth2', '/login?next=cli_state']) {
    assert.equal(routesToControl(new URL(path, 'https://fixture.invalid')), false, path);
  }
});

test('control forwarding preserves request and response without following redirects', async () => {
  const request = new Request('https://fixture.invalid/api/v1/storage?x=1', { method: 'POST', headers: { authorization: 'Bearer fixture', cookie: 'session=fixture' }, body: 'stream-body', duplex: 'half' });
  const result = await dispatch(request, { async fetch(forwarded) {
    assert.equal(forwarded.url, request.url);
    assert.equal(forwarded.redirect, 'manual');
    assert.equal(forwarded.headers.get('authorization'), 'Bearer fixture');
    assert.equal(forwarded.headers.get('cookie'), 'session=fixture');
    assert.equal(await forwarded.text(), 'stream-body');
    return new Response('response-body', { status: 307, headers: { location: '/login', 'set-cookie': 'session=next; HttpOnly' } });
  } }, () => { throw new Error('SSR called'); });
  assert.equal(result.status, 307);
  assert.equal(result.headers.get('location'), '/login');
  assert.equal(result.headers.get('set-cookie'), 'session=next; HttpOnly');
  assert.equal(await result.text(), 'response-body');
});

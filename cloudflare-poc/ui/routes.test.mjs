import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { routesToControl } from './routes.mjs';

test('service routes are separated from browser pages', () => {
  for (const path of ['/api/v1/auth', '/api', '/oauth/authorize', '/.well-known/terraform.json', '/v1/x', '/v2/', '/login?cli_state=abc']) {
    assert.equal(routesToControl(new URL(path, 'https://fixture.invalid')), true, path);
  }
  for (const path of ['/', '/login', '/auth/callback', '/api-docs', '/oauth2', '/login?next=cli_state']) {
    assert.equal(routesToControl(new URL(path, 'https://fixture.invalid')), false, path);
  }
});

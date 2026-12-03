import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { test } from 'node:test';
import { runConfigureFixture } from './ansible-configure-fixture.mjs';

function response() { return Response.json({ ansible_machine_auth: { fixture: { private_key: 'synthetic-private-key', password: 'synthetic-machine-password', become_password: 'synthetic-become-password' } }, ansible_vault_auth: { fixture: { password: 'synthetic-vault-password' } } }, { headers: { 'x-terrapod-secret-delivery': 'configure-credentials' } }); }
for (const fail of [false, true]) test(`real Ansible consumes labeled vault and machine credentials; cleans up on ${fail ? 'failure' : 'success'}`, async () => {
  let dir;
  const result = runConfigureFixture(response(), { fail, onPaths: paths => { dir = paths.dir; } });
  if (fail) await assert.rejects(result, error => { assert.match(error.stdout, /intentional fixture failure/); return true; });
  else assert.match((await result).stdout, /failed=0/);
  await assert.rejects(stat(dir), { code: 'ENOENT' });
});

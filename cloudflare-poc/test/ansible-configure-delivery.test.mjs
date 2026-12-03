import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile as callback } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const execFile = promisify(callback);
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { test } from 'node:test';
import { runConfigureFixture } from './ansible-configure-fixture.mjs';

const bundle = await build({ entryPoints: ['test/ansible-configure-worker.ts'], bundle: true, platform: 'node', format: 'esm', write: false });
const { configureDelivery } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
const payload = { ansible_machine_auth: { fixture: { private_key: 'synthetic-private-key', password: 'synthetic-machine-password', become_password: 'synthetic-become-password' } }, ansible_vault_auth: { fixture: { password: 'synthetic-vault-password' } } };
const document = '{"synthetic":"encrypted-document"}', digest = createHash('sha256').update(document).digest('hex');
const input = { workspace: 'ws', run: 'run', version: 'v1', digest, leaseHash: 'hash', nonce: 'nonce' };
function fixture(onDecrypt = () => {}, encrypted = document, decrypt = async () => Response.json(payload)) {
  const ciphertextDigest = createHash('sha256').update(encrypted).digest('hex');
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`CREATE TABLE configure_fixture_attempts (workspace_id TEXT, run_id TEXT, phase TEXT, attempt_nonce TEXT, fence INTEGER, secret_version TEXT, delivery TEXT, ciphertext_sha256 TEXT, lease_hash TEXT, expires_at INTEGER, active INTEGER);
    CREATE TABLE secret_delivery_audit (workspace_id TEXT, run_id TEXT, phase TEXT, attempt_nonce TEXT, fence INTEGER, secret_version TEXT, delivery TEXT, ciphertext_sha256 TEXT, accessed_at INTEGER);`);
  sqlite.prepare("INSERT INTO configure_fixture_attempts VALUES ('ws','run','configure','nonce',1,'v1','configure-credentials',?,'hash',unixepoch()+60,1)").run(ciphertextDigest);
  const DB = { prepare(sql) { const s = sqlite.prepare(sql); return { bind(...params) { return { async first() { return s.get(...params) ?? null; } }; } }; } };
  const env = { DB, SECRET_DOCS: { async get(key) { assert.equal(key, 'ws/v1.json'); return { size: Buffer.byteLength(encrypted), async text() { return encrypted; } }; } }, BROKER: { async fetch(_url, request) { onDecrypt(sqlite); return decrypt(JSON.parse(request.body).document); } } };
  return { sqlite, env };
}

test('configure lease delivers credentials to a real Ansible playbook and records audit', async () => {
  const { sqlite, env } = fixture();
  const result = await configureDelivery(env, input);
  assert.match((await runConfigureFixture(result)).stdout, /failed=0/);
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM secret_delivery_audit').get().n, 1);
});

test('plans, apply, unrelated and expired leases are denied', async () => {
  for (const mutation of ["UPDATE configure_fixture_attempts SET phase='plan'", "UPDATE configure_fixture_attempts SET phase='apply'", "UPDATE configure_fixture_attempts SET expires_at=unixepoch()-1", "UPDATE configure_fixture_attempts SET active=0"]) {
    const { sqlite, env } = fixture(); sqlite.exec(mutation);
    await assert.rejects(configureDelivery(env, input), { status: 403 });
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM secret_delivery_audit').get().n, 0);
  }
  for (const changed of [{workspace:'other'}, {run:'other'}, {version:'other'}, {digest:'other'}, {leaseHash:'other'}, {nonce:'other'}]) {
    const { sqlite, env } = fixture();
    await assert.rejects(configureDelivery(env, { ...input, ...changed }), { status: 403 });
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM secret_delivery_audit').get().n, 0);
  }
});

test('lease replacement during decrypt prevents delivery and audit', async () => {
  const { sqlite, env } = fixture(db => db.exec("UPDATE configure_fixture_attempts SET attempt_nonce='replacement', fence=2"));
  await assert.rejects(configureDelivery(env, input), { status: 409 });
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM secret_delivery_audit').get().n, 0);
});

// This uses a fresh local age identity and the actual SOPS binary, with the same
// resolver and test-only lease selector as the in-flight replacement test.
test('real SOPS credentials reach real Ansible through the configure resolver', { skip: !process.env.TP_SOPS_BIN, timeout: 40000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'terrapod-configure-sops-'));
  try {
    const key = join(dir, 'age-key.txt'), plaintext = join(dir, 'credentials.json'), encryptedPath = join(dir, 'encrypted.json');
    const generated = await execFile('age-keygen', ['-o', key]);
    const recipient = generated.stderr.match(/Public key: (age1\S+)/)?.[1];
    assert.ok(recipient);
    await writeFile(plaintext, JSON.stringify(payload), { mode: 0o600 });
    const encrypted = (await execFile(process.env.TP_SOPS_BIN, ['--encrypt', '--age', recipient, plaintext])).stdout;
    assert.ok(!encrypted.includes('synthetic-machine-password'));
    const { sqlite, env } = fixture(() => {}, encrypted, async deliveredDocument => {
      assert.equal(deliveredDocument, encrypted);
      await writeFile(encryptedPath, deliveredDocument, { mode: 0o600 });
      const { stdout } = await execFile(process.env.TP_SOPS_BIN, ['--decrypt', encryptedPath], { env: { ...process.env, SOPS_AGE_KEY_FILE: key } });
      return new Response(stdout, { headers: { 'content-type': 'application/json' } });
    });
    const realInput = { ...input, digest: createHash('sha256').update(encrypted).digest('hex') };
    assert.match((await runConfigureFixture(await configureDelivery(env, realInput))).stdout, /failed=0/);
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM secret_delivery_audit').get().n, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

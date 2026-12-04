// Run with TP_PINNED_MIGRATE pointing to the beta.7 binary and, if needed,
// TP_FIXTURE_DEPENDENCIES pointing to a cloudflare-poc with installed packages.
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { startTarget } from './migration-fixture.mjs';
const binary = process.env.TP_PINNED_MIGRATE;
if (!binary) throw new Error('Set TP_PINNED_MIGRATE to the beta.7 terrapod-migrate binary');
const candidateDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const run = promisify(execFile);
let version;
try { version = (await run(binary, ['--version'], { timeout: 10000 })).stdout.trim(); }
catch { throw new Error('Could not read migrator version'); }
if (version !== '2.0.0-beta.7') throw new Error('Migrator version must be 2.0.0-beta.7');
const temp = await mkdtemp(join(tmpdir(), 'atlantis-state-probe-'));
let target;
try { target = await startTarget({ candidateDir }); }
catch { await rm(temp, { recursive: true, force: true }); throw new Error('Local fixture startup failed'); }
const env = { PATH: process.env.PATH, TERRAPOD_TOKEN: target.adminToken, TERRAPOD_HOSTNAME: target.origin };
const results = [];
async function command(name, args) {
  let exit = 0, output;
  try { const r = await run(binary, args, { cwd: temp, env, timeout: 30000 }); output = r.stdout + r.stderr; }
  catch (e) { exit = e.code; output = (e.stdout ?? '') + (e.stderr ?? ''); }
  results.push({ name, exit });
  return { exit, output };
}
try {
  const headers = { authorization: `Bearer ${target.adminToken}`, 'content-type': 'application/vnd.api+json' };
  const created = await fetch(target.origin + '/api/v1/workspaces', { method: 'POST', headers, body: JSON.stringify({ data: { type: 'workspaces', attributes: { name: 'atlantis-probe', 'execution-mode': 'local' } } }) });
  assert.equal(created.status, 201, 'Fixture workspace creation failed');
  const id = (await created.json()).data.id;
  await writeFile(join(temp, 'main.tf'), 'terraform {}\n');
  await writeFile(join(temp, 'terraform.tfstate'), JSON.stringify({ version: 4, lineage: 'fixture-lineage', serial: 42, terraform_version: '1.12.4', outputs: {}, resources: [] }));
  const journal = join(temp, 'migration-state.json');
  const args = ['apply', '--source', 'atlantis', '--source-dir', temp, '--workspace', 'atlantis-probe', '--state-file', journal];
  assert.equal((await command('preview', args)).exit, 0);
  for (const name of ['apply', 'rerun']) {
    const result = await command(name, [...args, '--apply']);
    assert.notEqual(result.exit, 0);
    const lockConflict = /workspace execution mode and lock must authorize this writer/i.test(result.output);
    results.at(-1).lockConflict = lockConflict;
    assert.ok(lockConflict, 'Expected lock authorization conflict');
  }
  const verify = await command('verify', ['verify', '--state-file', journal]);
  assert.equal(verify.exit, 0);
  results.at(-1).oneWorkspaceOK = /1 checked, 1 ok, 0 failed/.test(verify.output);
  assert.ok(results.at(-1).oneWorkspaceOK, 'Expected one workspace verified');
  const rollback = await command('rollback-preview', ['rollback', '--state-file', journal]);
  assert.equal(rollback.exit, 0);
  results.at(-1).zeroDeletions = /would delete:\s*0 workspace\(s\)/.test(rollback.output);
  assert.ok(results.at(-1).zeroDeletions, 'Expected zero rollback deletions');
  const state = await fetch(target.origin + `/api/tfe/v2/workspaces/${id}/current-state-version`, { headers });
  assert.equal(state.status, 404, 'target acquired an unexpected current state');
  results.push({ name: 'current-state', status: state.status });
  console.log(JSON.stringify({ fingerprint: target.fingerprint, results }, null, 2));
} finally { await target.close(); await rm(temp, { recursive: true, force: true }); }

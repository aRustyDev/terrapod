import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, execFile as callback } from 'node:child_process';
import { promisify } from 'node:util';
const execFile = promisify(callback);
async function fixture(cancel) {
  const dir = await mkdtemp(join(tmpdir(), 'runner-test-'));
  const pass = join(dir, 'pass'), encrypted = join(dir, 'encrypted');
  await writeFile(pass, 'vault-password\n'); await writeFile(encrypted, 'secret-value');
  const env = { ...process.env, HOME: dir, ANSIBLE_HOME: dir, ANSIBLE_LOCAL_TEMP: dir };
  await execFile('ansible-vault', ['encrypt', '--vault-id', `fixture@${pass}`, encrypted], { env });
  const inline = (await readFile(encrypted, 'utf8')).trimEnd().split('\n').map(line => `      ${line}`).join('\n');
  const playbook = cancel ? '- hosts: localhost\n  gather_facts: false\n  tasks:\n    - ansible.builtin.command: sleep 30\n' : `- hosts: localhost\n  gather_facts: false\n  vars:\n    secret: !vault |\n${inline}\n  tasks:\n    - ansible.builtin.assert:\n        that:\n          - secret == 'secret-value'\n          - ansible_password == 'machine-password'\n          - lookup('ansible.builtin.file', ansible_ssh_private_key_file) == 'private-key'\n`;
  const events = []; let polls = 0;
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    events.push({ path: req.url, auth: req.headers.authorization, body, selected: req.headers['x-terrapod-run'] });
    if (req.url.endsWith('/claim')) { res.writeHead(200); res.end(JSON.stringify({ id: 'run', token: 'attempt-token' })); }
    else if (req.url.endsWith('/config')) { res.writeHead(200); res.end(JSON.stringify({ playbook, inventory: { all: { hosts: { localhost: { ansible_connection: 'local', ansible_password: '${terrapod:fixture.password}', ansible_ssh_private_key_file: '${terrapod:fixture.private_key}' } } } } })); }
    else if (req.url.endsWith('/secrets')) { res.writeHead(200, { 'cache-control': 'no-store', 'x-terrapod-secret-delivery': 'configure-credentials' }); res.end(JSON.stringify({ ansible_machine_auth: { fixture: { private_key: 'private-key', password: 'machine-password' } }, ansible_vault_auth: { fixture: { password: 'vault-password' } } })); }
    else if (req.url.endsWith('/liveness')) { res.writeHead(cancel && ++polls > 1 ? 403 : 204); res.end(); }
    else { res.writeHead(204); res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const child = spawn(process.execPath, [resolve('ansible-runner/runner.mjs')], { env: { ...env, TP_CONTROL_URL: `http://127.0.0.1:${server.address().port}`, TP_ALLOW_HTTP_LOOPBACK: '1', TP_CONFIGURE_RUNNER_TOKEN: 'claim-token', TP_CONFIGURE_RUN_ID: 'run' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = ''; child.stdout.on('data', b => output += b); child.stderr.on('data', b => output += b);
    const code = await new Promise(resolve => child.on('close', resolve));
    assert.equal(code, 0); assert.equal(output, '');
    assert.equal(events[0].auth, 'Bearer claim-token'); assert.equal(events[0].selected, 'run');
    assert.ok(events.slice(1).every(e => e.auth === 'Bearer attempt-token'));
    const complete = events.find(e => e.path.endsWith('/complete'));
    if (cancel) assert.equal(complete, undefined); else assert.deepEqual(JSON.parse(complete.body), { status: 'succeeded' });
  } finally { await new Promise(resolve => server.close(resolve)); await rm(dir, { recursive: true, force: true }); }
}
test('runs Ansible with labeled Vault and private inventory', async () => fixture(false));
test('terminates a cancelled attempt', async () => fixture(true));

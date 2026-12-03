// Test-only adapter; this is not a production scheduler or transport.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile as callback } from 'node:child_process';
import { promisify } from 'node:util';
const execFile = promisify(callback);

export async function runConfigureFixture(response, { fail = false, onPaths = () => {} } = {}) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-terrapod-secret-delivery'), 'configure-credentials');
  const credentials = await response.json();
  const machine = credentials.ansible_machine_auth.fixture, vault = credentials.ansible_vault_auth.fixture;
  assert.ok(machine.private_key && machine.password && machine.become_password && vault.password);
  const dir = await mkdtemp(join(tmpdir(), 'terrapod-ansible-fixture-'));
  try {
    const env = { ...process.env, ANSIBLE_HOME: join(dir, 'home'), ANSIBLE_LOCAL_TEMP: join(dir, 'local'), ANSIBLE_NOCOLOR: '1' };
    await mkdir(env.ANSIBLE_HOME, { mode: 0o700 });
    await mkdir(env.ANSIBLE_LOCAL_TEMP, { mode: 0o700 });
    const key = join(dir, 'machine-key'), vaultPassword = join(dir, 'vault-password'), inventory = join(dir, 'inventory.json');
    const secrets = join(dir, 'secret-vars.yml'), playbook = join(dir, 'play.yml');
    await writeFile(key, machine.private_key, { mode: 0o600 });
    await writeFile(vaultPassword, vault.password + '\n', { mode: 0o600 });
    await writeFile(inventory, JSON.stringify({ all: { hosts: { localhost: { ansible_connection: 'local', ansible_ssh_private_key_file: key, ansible_password: machine.password, ansible_become_password: machine.become_password } } } }), { mode: 0o600 });
    await writeFile(secrets, 'fixture_vault_value: synthetic-vault-value\n', { mode: 0o600 });
    await writeFile(playbook, `- hosts: localhost\n  gather_facts: false\n  vars_files:\n    - ${secrets}\n  tasks:\n    - name: Assert decrypted vault and inventory credentials\n      ansible.builtin.assert:\n        that:\n          - fixture_vault_value == 'synthetic-vault-value'\n          - ansible_ssh_private_key_file == '${key}'\n          - ansible_password == 'synthetic-machine-password'\n          - ansible_become_password == 'synthetic-become-password'\n          - lookup('ansible.builtin.file', ansible_ssh_private_key_file) == 'synthetic-private-key'\n      no_log: true\n${fail ? '    - ansible.builtin.fail:\n        msg: intentional fixture failure\n' : ''}`, { mode: 0o600 });
    for (const path of [key, vaultPassword, inventory, secrets, playbook]) assert.equal((await stat(path)).mode & 0o777, 0o600);
    await onPaths({ dir, key, vaultPassword, inventory });
    await execFile('ansible-vault', ['encrypt', '--vault-id', `fixture@${vaultPassword}`, secrets], { env });
    return await execFile('ansible-playbook', ['-i', inventory, '--vault-id', `fixture@${vaultPassword}`, playbook], { env });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

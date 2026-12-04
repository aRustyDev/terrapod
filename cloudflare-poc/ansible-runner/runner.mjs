#!/usr/bin/env node
import { mkdtemp, mkdir, writeFile, rm, chown, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const timeout = 5000;
const runFile = promisify(execFile);
const verifyIsolation = `
const fs = require('node:fs');
if (process.getuid() !== 65534 || process.getgid() !== 65534 || 'TP_CONFIGURE_RUNNER_TOKEN' in process.env) process.exit(1);
for (const file of fs.readdirSync('.')) {
  const info = fs.statSync(file);
  if ((info.mode & 0o777) !== (info.isDirectory() ? 0o700 : 0o600)) process.exit(1);
}
if ((fs.statSync('.').mode & 0o777) !== 0o700) process.exit(1);
try {
  fs.accessSync('/proc/' + process.argv[1] + '/environ', fs.constants.R_OK);
  process.exit(1);
} catch (error) {
  if (!['EACCES', 'EPERM', 'ENOENT'].includes(error.code)) process.exit(1);
}
`;
const verifyListenerIsolation = `
const fs = require('node:fs');
const parent = Number(process.argv[1]);
if (process.getuid() !== 1000 || process.getgid() !== 1000 || process.ppid !== parent ||
    'TP_AUTH_TOKEN' in process.env || 'TP_CONFIGURE_RUNNER_TOKEN' in process.env || 'LD_PRELOAD' in process.env) process.exit(1);
const proc = '/proc/' + parent;
if (!fs.statSync(proc).isDirectory()) process.exit(1);
for (const inspect of [
  () => fs.openSync(proc + '/environ', 'r'),
  () => fs.openSync(proc + '/mem', 'r'),
  () => fs.readdirSync(proc + '/fd'),
  () => fs.readlinkSync(proc + '/root'),
]) {
  try {
    inspect();
    process.exit(1);
  } catch (error) {
    if (!['EACCES', 'EPERM'].includes(error.code)) process.exit(1);
  }
}
`;
const listenerRunID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function controlUrl(value, allowLoopback) {
  const url = new URL(value);
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw Error('Invalid control URL');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && allowLoopback === '1' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw Error('Invalid control URL');
  return url.origin;
}
async function request(base, path, token, { deadline = timeout, ...options } = {}) {
  return fetch(base + path, { ...options, redirect: 'error', signal: AbortSignal.timeout(deadline), headers: { authorization: `Bearer ${token}`, ...options.headers } });
}
function requireStatus(response, status) { if (response.status !== status) throw Error('Control request failed'); }
async function file(dir, name, contents) {
  const path = join(dir, name);
  await writeFile(path, contents, { mode: 0o600, flag: 'wx' });
  return path;
}
function substitute(value, machines, keys) {
  if (Array.isArray(value)) return value.map(v => substitute(v, machines, keys));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, machines, keys)]));
  if (typeof value !== 'string') return value;
  return value.replace(/\$\{terrapod:([a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127})\.(private_key|password|become_password)\}/g, (_, name, field) => {
    if (!Object.hasOwn(machines, name) || typeof machines[name]?.[field] !== 'string') throw Error('Missing credential');
    return field === 'private_key' ? keys[name] : machines[name][field];
  });
}
async function giveAttemptToChild(path, uid, gid) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) await giveAttemptToChild(child, uid, gid);
    await chown(child, uid, gid);
  }
  await chown(path, uid, gid);
}
async function execute(base, id, token, config, secrets) {
  const dir = await mkdtemp(join(tmpdir(), 'terrapod-configure-'));
  let child;
  try {
    const machines = secrets.ansible_machine_auth ?? {}, vaults = secrets.ansible_vault_auth ?? {};
    const keys = Object.create(null), vaultArgs = [];
    let i = 0;
    for (const [name, fields] of Object.entries(machines)) if (typeof fields.private_key === 'string') keys[name] = await file(dir, `key-${i++}`, fields.private_key);
    for (const [name, fields] of Object.entries(vaults)) {
      if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(name) || typeof fields.password !== 'string' || /[\r\n]/.test(fields.password)) throw Error('Invalid vault credential');
      vaultArgs.push('--vault-id', `${name}@${await file(dir, `vault-${i++}`, fields.password + '\n')}`);
    }
    if (typeof config.playbook !== 'string' || !config.inventory || typeof config.inventory !== 'object' || Array.isArray(config.inventory)) throw Error('Invalid configuration');
    const inventory = await file(dir, 'inventory.json', JSON.stringify(substitute(config.inventory, machines, keys)));
    const playbook = await file(dir, 'playbook.yml', config.playbook);
    const home = join(dir, 'home'), local = join(dir, 'local');
    await mkdir(home, { mode: 0o700 }); await mkdir(local, { mode: 0o700 });
    const isolate = process.env.TP_ANSIBLE_UNPRIVILEGED === '1';
    if (isolate) {
      if (typeof process.getuid !== 'function' || process.getuid() !== 0) throw Error('Cannot isolate Ansible');
      await giveAttemptToChild(dir, 65534, 65534);
    }
    const childOptions = { cwd: dir, ...(isolate ? { uid: 65534, gid: 65534 } : {}),
      env: { PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin', HOME: home, ANSIBLE_HOME: home, ANSIBLE_LOCAL_TEMP: local, ANSIBLE_NOCOLOR: '1' },
    };
    if (isolate) await runFile(process.execPath, ['-e', verifyIsolation, String(process.pid)], { ...childOptions, timeout });
    const live = async () => (await request(base, `/internal/configure/runs/${encodeURIComponent(id)}/liveness`, token)).status === 204;
    if (!await live()) throw Error('Attempt inactive');
    child = spawn('ansible-playbook', ['-i', inventory, ...vaultArgs, playbook], {
      ...childOptions, detached: true, stdio: 'ignore',
    });
    let done = false, code = null;
    const finished = new Promise(resolve => { child.once('error', () => { done = true; resolve(); }); child.once('exit', c => { code = c; done = true; resolve(); }); });
    while (!done) {
      await Promise.race([finished, pause(1000)]);
      if (!done) {
        let active = false; try { active = await live(); } catch { /* Fail closed on uncertainty. */ }
        if (!active) {
          try { process.kill(-child.pid, 'SIGTERM'); } catch {}
          await Promise.race([finished, pause(2000)]);
          if (!done) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} await finished; }
          return null;
        }
      }
    }
    return code === 0 ? 'succeeded' : 'failed';
  } finally {
    // The leader may exit before its descendants; always invalidate its group.
    if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
    await rm(dir, { recursive: true, force: true });
  }
}
async function runAttempt(base, id, token) {
  const prefix = `/internal/configure/runs/${encodeURIComponent(id)}`;
  let status = 'failed';
  try {
    const config = await request(base, `${prefix}/config`, token); requireStatus(config, 200);
    const secrets = await request(base, `${prefix}/secrets`, token, { deadline: 15000 });
    requireStatus(secrets, 200);
    if (secrets.headers.get('x-terrapod-secret-delivery') !== 'configure-credentials' || !/\bno-store\b/i.test(secrets.headers.get('cache-control') || '')) throw Error('Invalid secret delivery');
    const credentials = await secrets.json();
    if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) throw Error('Invalid secret delivery');
    status = await execute(base, id, token, await config.json(), credentials);
  } catch { status = 'failed'; }
  if (status) { const response = await request(base, `${prefix}/complete`, token, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status }) }); requireStatus(response, 204); }
}
async function runListenerJob() {
  const { TP_PHASE, TP_RUN_ID, TP_API_URL, TP_AUTH_TOKEN } = process.env;
  const id = `cfg-${TP_RUN_ID}`;
  const [kind, runID, credential, ...rest] = (TP_AUTH_TOKEN ?? '').split('.');
  if (TP_PHASE !== 'configure' || !listenerRunID.test(TP_RUN_ID ?? '') ||
      kind !== 'configurelease' || runID !== id || !credential || rest.length) throw Error('Invalid listener assignment');
  if (process.platform !== 'linux' || process.getuid() !== 1000 || process.getgid() !== 1000 ||
      !process.execArgv.includes('--disable-sigusr1') || process.env.TP_ANSIBLE_UNPRIVILEGED === '1') throw Error('Invalid listener isolation');
  const base = controlUrl(TP_API_URL, process.env.TP_ALLOW_HTTP_LOOPBACK);
  delete process.env.TP_AUTH_TOKEN;
  await runFile(process.execPath, ['-e', verifyListenerIsolation, String(process.pid)], { env: {}, timeout });
  await runAttempt(base, id, TP_AUTH_TOKEN);
}
async function main() {
  if (process.env.TP_CONFIGURE_LISTENER_JOB === '1') return runListenerJob();
  const base = controlUrl(process.env.TP_CONTROL_URL, process.env.TP_ALLOW_HTTP_LOOPBACK);
  const claimToken = process.env.TP_CONFIGURE_RUNNER_TOKEN;
  if (!claimToken) throw Error('Missing runner token');
  const headers = process.env.TP_CONFIGURE_RUN_ID ? { 'x-terrapod-run': process.env.TP_CONFIGURE_RUN_ID } : {};
  const claim = await request(base, '/internal/configure/claim', claimToken, { method: 'POST', headers });
  if (claim.status === 204) return;
  requireStatus(claim, 200);
  const { id, token } = await claim.json();
  if (typeof id !== 'string' || !id || typeof token !== 'string' || !token) throw Error('Invalid claim');
  await runAttempt(base, id, token);
}
main().catch(() => { process.stderr.write('Configure runner failed\n'); process.exitCode = 1; });

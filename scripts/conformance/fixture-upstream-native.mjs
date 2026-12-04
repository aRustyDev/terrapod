import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFile, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { SHA, tokenScript } from './fixture-upstream.mjs';

const exec = promisify(execFile);
const host = '127.0.0.1';
const random = () => randomBytes(24).toString('hex');

function availablePort() {
  return new Promise((resolve, reject) => {
    const socket = createServer();
    socket.once('error', reject);
    socket.listen(0, host, () => {
      const port = socket.address().port;
      socket.close(error => error ? reject(error) : resolve(port));
    });
  });
}

function startProcess(program, args, options) {
  const child = spawn(program, args, { ...options, stdio: 'ignore' });
  let exited = false;
  const done = new Promise(resolve => {
    for (const event of ['exit', 'error']) child.once(event, () => {
      exited = true;
      resolve();
    });
  });
  return {
    running: () => !exited,
    async close() {
      if (!exited) child.kill('SIGTERM');
      const stopped = await Promise.race([done.then(() => true), delay(3000, false, { ref: false })]);
      if (!stopped) {
        child.kill('SIGKILL');
        await done;
      }
    },
  };
}

async function waitForService(process, check, label, signal) {
  const deadline = Date.now() + 45000;
  do {
    signal.throwIfAborted();
    if (!process.running()) throw new Error(label + ' exited');
    if (await check().catch(() => false)) return;
    await delay(250, undefined, { signal });
  } while (Date.now() < deadline);
  throw new Error(label + ' did not become ready');
}

export async function startNative({ source, root, signal: externalSignal }) {
  const hostConfig = await lstat('/etc/terrapod/config.yaml').then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (hostConfig) throw new Error('Native fixture requires a host without /etc/terrapod/config.yaml');
  const runtime = resolve(root);
  const dir = await mkdtemp(join(runtime, 'run-'));
  const data = join(dir, 'data');
  const checkout = join(dir, 'source');
  const pg = name => join(runtime, 'pg', 'bin', name);
  const redis = name => join(runtime, 'redis-7.4.7', 'src', name);
  const python = name => join(runtime, 'venv', 'bin', name);
  let postgres, cache, api, closing;
  const lifetime = new AbortController();
  const signal = externalSignal ? AbortSignal.any([externalSignal, lifetime.signal]) : lifetime.signal;
  const environment = { PATH: process.env.PATH, TMPDIR: dir, LC_ALL: 'C' };
  const postgresOptions = { env: environment, timeout: 35000, signal };
  function close() {
    if (!closing) {
      lifetime.abort();
      closing = (async () => {
        await api?.close();
        await Promise.all([cache?.close(), postgres?.close()]);
        await rm(dir, { recursive: true, force: true });
      })();
    }
    return closing;
  }
  try {
    const databasePort = await availablePort();
    const redisPort = await availablePort();
    const apiPort = await availablePort();
    const origin = 'http://' + host + ':' + apiPort;
    const databasePassword = random(), cachePassword = random();
    const browserLogin = { email: 'admin@example.test', password: random() };
    const database = 'postgresql+asyncpg://terrapod:' + databasePassword + '@' + host + ':' + databasePort + '/terrapod';
    const env = {
      ...environment,
      PYTHONPATH: join(checkout, 'services'),
      PYTHONDONTWRITEBYTECODE: '1',
      DATABASE_URL: database,
      TERRAPOD_DATABASE_URL: database,
      TERRAPOD_REDIS_URL: 'redis://:' + cachePassword + '@' + host + ':' + redisPort,
      TERRAPOD_STORAGE__BACKEND: 'filesystem',
      TERRAPOD_STORAGE__FILESYSTEM__ROOT_DIR: join(dir, 'storage'),
      TERRAPOD_STORAGE__FILESYSTEM__BASE_URL: origin,
      TERRAPOD_BOOTSTRAP_ADMIN_EMAIL: browserLogin.email,
      TERRAPOD_BOOTSTRAP_ADMIN_PASSWORD: browserLogin.password,
    };
    await mkdir(checkout);
    const archive = join(dir, 'source.tar');
    await exec('git', ['-C', source, 'archive', '--format=tar', '--output=' + archive, SHA], postgresOptions);
    await exec('tar', ['-xf', archive, '-C', checkout], postgresOptions);
    const passwordFile = join(dir, 'database-password');
    await writeFile(passwordFile, databasePassword, { mode: 0o600 });
    await exec(pg('initdb'), ['-D', data, '-U', 'terrapod', '--encoding=UTF8',
      '--auth=scram-sha-256', '--pwfile=' + passwordFile, '--no-locale'], postgresOptions);
    await rm(passwordFile);
    await appendFile(join(data, 'postgresql.conf'), "\nlisten_addresses = '127.0.0.1'\nport = " + databasePort + "\nunix_socket_directories = ''\n");
    signal.throwIfAborted();
    postgres = startProcess(pg('postgres'), ['-D', data], { cwd: dir, env: environment });
    await waitForService(postgres, async () => {
      await exec(pg('pg_isready'), ['-h', host, '-p', String(databasePort)], { ...postgresOptions, timeout: 1500 });
      return true;
    }, 'Native PostgreSQL', signal);
    await exec(pg('createdb'), ['-h', host, '-p', String(databasePort), '-U', 'terrapod', 'terrapod'],
      { ...postgresOptions, env: { ...environment, PGPASSWORD: databasePassword } });

    const redisConfig = join(dir, 'redis.conf');
    await writeFile(redisConfig, [
      'bind ' + host, 'port ' + redisPort, 'save ""', 'appendonly no', 'requirepass ' + cachePassword,
    ].join('\n') + '\n', { mode: 0o600 });
    signal.throwIfAborted();
    cache = startProcess(redis('redis-server'), [redisConfig], { cwd: dir, env: environment });
    await waitForService(cache, async () => {
      const { stdout } = await exec(redis('redis-cli'), ['-h', host, '-p', String(redisPort), 'ping'],
        { env: { ...environment, REDISCLI_AUTH: cachePassword }, timeout: 1500, signal });
      return stdout.trim() === 'PONG';
    }, 'Native Redis', signal);

    const options = { cwd: checkout, env, timeout: 120000, maxBuffer: 8 * 1024 * 1024, signal };
    await exec(python('alembic'), ['upgrade', 'head'], options);
    await exec(python('python'), ['-m', 'terrapod.cli.bootstrap'], options);
    const token = await exec(python('python'), ['-c', tokenScript], options);
    const adminToken = token.stdout.match(/^FIXTURE_TOKEN=(\S+)$/m)?.[1];
    if (!adminToken) throw new Error('Native fixture token could not be created');
    signal.throwIfAborted();
    api = startProcess(python('uvicorn'), ['terrapod.api.app:app', '--host', host, '--port', String(apiPort)],
      { cwd: checkout, env });
    await waitForService(api, async () => (await fetch(origin + '/health', {
      redirect: 'error', signal: AbortSignal.timeout(2000),
    })).ok, 'Native Terrapod API', signal);
    return { origin, adminToken, browserLogin, fingerprint: SHA,
      capabilities: { discovery: true, workspaces: true, 'listener-join-heartbeat': true }, close };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

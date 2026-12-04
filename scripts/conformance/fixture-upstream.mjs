import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const run = promisify(execFile);
export const SHA = '9f90abaad84d50556ee3bcd705eb9569439b5f35';
export const tokenScript = `import asyncio, os
from sqlalchemy.ext.asyncio import create_async_engine, AsyncSession
from terrapod.auth.api_tokens import create_api_token
async def main():
    engine = create_async_engine(os.environ['DATABASE_URL'])
    async with AsyncSession(engine) as session:
        _, raw = await create_api_token(session, bound_to=None, created_by='conformance', kind='service_detached', pinned_roles=['admin'], description='conformance')
        await session.commit()
        print('FIXTURE_TOKEN=' + raw)
    await engine.dispose()
asyncio.run(main())`;

export async function verifyPinnedSource(sourceDir) {
  const source = resolve(sourceDir);
  const head = (await run('git', ['-C', source, 'rev-parse', 'HEAD'])).stdout.trim();
  if (head !== SHA) throw new Error(`Upstream source must be at ${SHA}, got ${head}`);
  const status = (await run('git', ['-C', source, 'status', '--porcelain', '--untracked-files=all'])).stdout;
  if (status.trim()) throw new Error('Upstream source checkout must be clean');
  return source;
}

export async function startUpstream({ sourceDir, signal }) {
  const source = await verifyPinnedSource(sourceDir);
  const nativeRoot = process.env.TERRAPOD_NATIVE_FIXTURE_ROOT;
  if (nativeRoot) {
    const { startNative } = await import('./fixture-upstream-native.mjs');
    return startNative({ source, root: nativeRoot, signal });
  }
  const id = randomBytes(8).toString('hex');
  const project = `tpconf${id}`;
  const dir = await mkdtemp(join(tmpdir(), 'tpconf-'));
  const file = join(dir, 'compose.json');
  const context = join(dir, 'source');
  await mkdir(context);
  try {
    await run('git', ['-C', source, 'archive', '--format=tar', `--output=${join(dir, 'source.tar')}`, SHA]);
    await run('tar', ['-xf', join(dir, 'source.tar'), '-C', context]);
    await mkdir(join(context, 'docker', 'query-bin'), { recursive: true });
    await run('docker', ['run', '--rm', '-v', `${context}:/src`, '-w', '/src/query', 'golang:1.26', 'go', 'build', '-trimpath', '-o', '../docker/query-bin/terrapod-query', './cmd/terrapod-query'], { timeout: 900000, maxBuffer: 8 * 1024 * 1024 });
  } catch (error) { await rm(dir, { recursive: true, force: true }); throw error; }
  const password = randomBytes(24).toString('hex');
  const dbUrl = `postgresql+asyncpg://terrapod:${password}@postgres:5432/terrapod`;
  const compose = { services: {
    postgres: { image: 'postgres:16-alpine', environment: { POSTGRES_USER: 'terrapod', POSTGRES_PASSWORD: password, POSTGRES_DB: 'terrapod' }, healthcheck: { test: ['CMD-SHELL', 'pg_isready -U terrapod'], interval: '2s', timeout: '2s', retries: 60 } },
    redis: { image: 'redis:7-alpine', healthcheck: { test: ['CMD', 'redis-cli', 'ping'], interval: '2s', timeout: '2s', retries: 60 } },
    api: { image: `${project}-api:local`, build: { context, dockerfile: 'docker/Dockerfile.api' }, environment: { DATABASE_URL: dbUrl, TERRAPOD_DATABASE_URL: dbUrl, TERRAPOD_REDIS_URL: 'redis://redis:6379', TERRAPOD_STORAGE__BACKEND: 'filesystem', TERRAPOD_STORAGE__FILESYSTEM__ROOT_DIR: '/tmp/terrapod-storage', TERRAPOD_BOOTSTRAP_ADMIN_EMAIL: 'admin@example.test', TERRAPOD_BOOTSTRAP_ADMIN_PASSWORD: randomBytes(24).toString('hex') }, ports: ['127.0.0.1::8000'], depends_on: { postgres: { condition: 'service_healthy' }, redis: { condition: 'service_healthy' } } }
  }};
  await writeFile(file, JSON.stringify(compose), { mode: 0o600 });
  const docker = (...args) => run('docker', ['compose', '-p', project, '-f', file, ...args], { maxBuffer: 8 * 1024 * 1024, timeout: 900000 });
  let closed = false;
  const close = async () => { if (closed) return; closed = true; try { await docker('down', '--volumes', '--remove-orphans'); await run('docker', ['image', 'rm', `${project}-api:local`]).catch(() => {}); } finally { await rm(dir, { recursive: true, force: true }); } };
  try {
    await docker('build', 'api');
    await docker('up', '-d', '--wait', 'postgres', 'redis');
    await docker('run', '--rm', '--no-deps', 'api', 'alembic', 'upgrade', 'head');
    await docker('run', '--rm', '--no-deps', 'api', 'python', '-m', 'terrapod.cli.bootstrap');
    const seeded = await docker('run', '--rm', '--no-deps', 'api', 'python', '-c', tokenScript);
    const adminToken = seeded.stdout.match(/FIXTURE_TOKEN=(\S+)/)?.[1];
    if (!adminToken) throw new Error('Upstream token service did not return a token');
    await docker('up', '-d', '--no-deps', 'api');
    const portOutput = (await docker('port', 'api', '8000')).stdout.trim();
    const port = portOutput.match(/:(\d+)$/)?.[1];
    if (!port) throw new Error(`No API port in ${portOutput}`);
    const origin = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 120000;
    while (true) {
      try { const res = await fetch(`${origin}/health`); if (res.ok) break; } catch {}
      if (Date.now() > deadline) throw new Error('Upstream API did not become healthy');
      await new Promise(r => setTimeout(r, 500));
    }
    return { origin, adminToken, fingerprint: SHA, capabilities: { discovery: true, workspaces: true, 'listener-join-heartbeat': true }, close };
  } catch (error) {
    try { await close(); } catch {}
    throw error;
  }
}

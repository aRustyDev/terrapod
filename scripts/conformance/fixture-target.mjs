import { createHash, randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { startListenerCA } from './listener-ca-fixture.mjs';

// Candidate code and installed dependencies are provided by the caller, never embedded here.
export async function startTarget({ candidateDir, enableListener = process.env.TERRAPOD_FIXTURE_LISTENER_CA === '1' }) {
  if (!candidateDir) throw new Error('candidateDir is required');
  candidateDir = resolve(candidateDir);
  const require = createRequire(join(candidateDir, 'package.json'));
  const { build } = require('esbuild');
  const { Miniflare, convertV4MiniflareOptions } = require('miniflare');
  const dir = await mkdtemp(join(tmpdir(), 'terrapod-fixture-'));
  let worker, listenerCA;
  try {
    await cp(join(candidateDir, 'src'), join(dir, 'src'), { recursive: true });
    await cp(join(candidateDir, 'migrations'), join(dir, 'migrations'), { recursive: true });
    if (enableListener) {
      await mkdir(join(dir, 'listener-ca'));
      await cp(join(candidateDir, 'listener-ca', 'main.go'), join(dir, 'listener-ca', 'main.go'), {recursive:true});
      await cp(join(candidateDir, 'listener-ca', 'go.mod'), join(dir, 'listener-ca', 'go.mod'));
    }
    const hash = createHash('sha256');
    async function fingerprintTree(path, relative = '') {
      for (const entry of (await readdir(path, { withFileTypes: true })).sort((a,b) => a.name.localeCompare(b.name))) {
        const rel = join(relative, entry.name), full = join(path, entry.name);
        if (entry.isDirectory()) await fingerprintTree(full, rel);
        else if (entry.isFile()) { hash.update(rel + '\0'); hash.update(await readFile(full)); hash.update('\0'); }
      }
    }
    await fingerprintTree(dir);
    const fingerprint = 'sha256:' + hash.digest('hex');
    const bundle = await build({ entryPoints: [join(dir, 'src/index.ts')], bundle: true,
      format: 'esm', platform: 'node', target: 'es2024', write: false,
      external: ['cloudflare:workers'], nodePaths: [join(candidateDir, 'node_modules')] });
    if (enableListener) listenerCA = await startListenerCA(dir);
    const adminToken = randomBytes(32).toString('hex');
    worker = new Miniflare(convertV4MiniflareOptions({ host: '127.0.0.1', port: 0, cf: false, workers: [{
      name: 'control', modules: [{ type: 'ESModule', path: 'control.mjs', contents: bundle.outputFiles[0].text }],
      compatibilityDate: '2026-11-18', compatibilityFlags: ['nodejs_compat'],
      d1Databases: { DB: 'control' }, r2Buckets: { STATE: 'state', STAGING: 'staging', ARTIFACTS: 'artifacts', SECRET_DOCS: 'secrets' },
      durableObjects: { STATE_EVENTS: { className: 'StateEvents', useSQLite: true }, WORKSPACE_LISTS: { className: 'WorkspaceLists', useSQLite: true } },
      ...(listenerCA ? { serviceBindings: { LISTENER_CA: request => fetch(new Request(listenerCA.origin + new URL(request.url).pathname, request), { redirect: 'manual' }) } } : {}),
      bindings: { ADMIN_TOKEN: adminToken, GRANT_SIGNING_KEY: randomBytes(32).toString('hex'),
        TRANSFER_TOKEN: randomBytes(32).toString('hex'), RUNNER_TOKEN: randomBytes(32).toString('hex') },
    }] }));
    const origin = (await worker.ready).origin;
    const db = await worker.getD1Database('DB');
    for (const name of (await readdir(join(dir, 'migrations'))).filter(n => /^\d{4}_.+\.sql$/.test(n)).sort()) {
      const schema = await readFile(join(dir, 'migrations', name), 'utf8');
      for (const statement of schema.trim().split(/\n(?=CREATE|ALTER|DROP)/)) await db.prepare(statement.trim()).run();
    }
    let closed = false;
    return { origin, adminToken, fingerprint, capabilities: { discovery: true, workspaces: true, transfer: false, 'listener-join-heartbeat': !!listenerCA },
      async close() { if (!closed) { closed = true; try { await worker.dispose(); } finally { if (listenerCA) await listenerCA.close(); await rm(dir, { recursive: true, force: true }); } } } };
  } catch (error) {
    if (worker) await worker.dispose().catch(() => {});
    if (listenerCA) await listenerCA.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

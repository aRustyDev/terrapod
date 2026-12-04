import { spawn } from 'node:child_process';
import { createServer, request } from 'node:http';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function createRelay(upstream) {
  const streams = new Map();
  const server = createServer((req, res) => {
    const destination = new URL(req.url, upstream);
    if (destination.origin !== upstream.origin) {
      res.writeHead(400).end();
      return;
    }
    const forwarded = request(destination, { method: req.method, headers: { ...req.headers, host: upstream.host } }, response => {
      res.writeHead(response.statusCode, response.headers);
      if (response.headers['content-type']?.startsWith('text/event-stream')) {
        const current = streams.get(destination.pathname) ?? new Set();
        current.add(forwarded);
        streams.set(destination.pathname, current);
        res.once('close', () => {
          current.delete(forwarded);
        });
      }
      response.on('error', () => res.destroy());
      response.pipe(res);
    });
    forwarded.on('error', () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    });
    res.once('close', () => forwarded.destroy());
    req.once('aborted', () => forwarded.destroy());
    req.pipe(forwarded);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    origin: 'http://127.0.0.1:' + server.address().port,
    drop(path) {
      const current = streams.get(path);
      if (!current?.size) return false;
      for (const stream of current) stream.destroy(new Error('fixture interrupted event stream'));
      return true;
    },
    async close() {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
    },
  };
}

export async function startBrowser(fixture, { directory, executablePath, signal }) {
  signal?.throwIfAborted();
  const url = new URL(fixture.origin);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/' || url.username || url.password) {
    throw new Error('Browser fixture requires a local API origin');
  }
  const root = resolve(directory);
  const revision = (await readFile(join(root, 'terrapod-source-revision'), 'utf8')).trim();
  if (revision !== '9f90abaad84d50556ee3bcd705eb9569439b5f35') throw new Error('Browser fixture requires the exact pinned WebUI');
  const web = join(root, 'web');
  const require = createRequire(join(root, 'e2e', 'package.json'));
  const { chromium } = require('@playwright/test');
  const command = join(web, 'node_modules', 'next', 'dist', 'bin', 'next');
  signal?.throwIfAborted();
  const relay = await createRelay(url);
  const preload = fileURLToPath(new URL('./browser-loopback.mjs', import.meta.url));
  const environment = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR };
  const child = spawn(process.execPath, ['--import', preload, command, 'dev', '-H', '127.0.0.1', '-p', '0'], {
    cwd: web, detached: process.platform !== 'win32',
    env: { ...environment, API_URL: relay.origin, METRICS_PORT: '0', NEXT_TELEMETRY_DISABLED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let failed = false;
  let output = '';
  child.on('error', () => { failed = true; });
  child.stdout.on('data', chunk => { output = (output + chunk).slice(-4096); });
  child.stderr.resume();
  const signalChild = code => {
    try {
      if (process.platform === 'win32') child.kill(code);
      else process.kill(-child.pid, code);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  };
  let launch, closing;
  const stopServer = async () => {
    try { await relay.close(); } finally {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const exit = once(child, 'exit');
        signalChild('SIGTERM');
        await Promise.race([exit, delay(3000, undefined, { ref: false })]);
        if (child.exitCode === null && child.signalCode === null) {
          signalChild('SIGKILL');
          await exit;
        }
      }
    }
  };
  const interrupt = () => { void close().catch(() => {}); };
  function close() {
    if (!closing) {
      signal?.removeEventListener('abort', interrupt);
      const stopBrowser = async () => {
        const browser = await launch?.catch(() => null);
        await browser?.close();
      };
      closing = Promise.allSettled([stopServer(), stopBrowser()]).then(results => {
        const failure = results.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
      });
    }
    return closing;
  }
  signal?.addEventListener('abort', interrupt, { once: true });
  try {
    let origin;
    for (let attempt = 0; attempt < 180; attempt++) {
      signal?.throwIfAborted();
      if (failed || child.exitCode !== null) throw new Error('Pinned WebUI failed to start');
      const address = output.match(/Local:\s+http:\/\/127\.0\.0\.1:(\d+)/)?.[1];
      if (address && /Ready in/.test(output)) { origin = 'http://127.0.0.1:' + address; break; }
      await delay(250, undefined, { signal });
    }
    if (!origin) throw new Error('Pinned WebUI did not become ready');
    launch = chromium.launch({
      headless: true, executablePath, env: environment, timeout: 20000,
      ...(signal && { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false }),
    });
    const browser = await launch;
    signal?.throwIfAborted();
    return { browser, origin, close, drop: relay.drop };
  } catch (error) {
    await close();
    throw error;
  }
}

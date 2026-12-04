import { createHash, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { VENDOR_KEYS } from '../src/binary-vendor-keys';

export interface CheckEnv {
  REGISTRY_ORIGIN: string;
  REGISTRY_READER: string;
  RUNNER_CHECK_KEY: string;
}

const releases = { terraform: '1.14.9', tofu: '1.12.4' } as const;
const maxMetadata = 16 * 1024;
const maxArchive = 64 * 1024 * 1024;
const hash = (value: string) => createHash('sha256').update(value).digest();

function error(status: number, detail: string): Response {
  return Response.json({ detail }, { status, headers: { 'Cache-Control': 'no-store' } });
}

async function metadata(response: Response): Promise<string> {
  if (!response.ok || !response.body) throw new Error('checksum unavailable');
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxMetadata) throw new Error('checksum too large');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('base64');
}

export async function runCheck(
  request: Request,
  env: CheckEnv,
  runner: (request: Request) => Promise<Response>,
  transport: typeof fetch = fetch,
): Promise<Response> {
  const token = request.headers.get('Authorization') ?? '';
  if (!env.RUNNER_CHECK_KEY || !timingSafeEqual(hash(token), hash(`Bearer ${env.RUNNER_CHECK_KEY}`))) {
    return error(401, 'Runner fixture credential required');
  }
  const tool = new URL(request.url).pathname.slice(1);
  if (request.method !== 'POST' || (tool !== 'terraform' && tool !== 'tofu')) {
    return error(404, 'Unknown runner check');
  }
  if (Number(request.headers.get('Content-Length')) > 0) return error(400, 'Runner checks do not accept a body');
  const origin = env.REGISTRY_ORIGIN;
  const get = (path: string) => transport(`${origin}${path}`, {
    headers: { Authorization: `Bearer ${env.REGISTRY_READER}` }, redirect: 'manual',
  });

  try {
    const health = await transport(`${origin}/healthz`, { redirect: 'manual' });
    const state = health.ok ? await health.json<{ ready: boolean; sealed: boolean }>() : null;
    if (!state?.ready || !state.sealed) return error(503, 'Registry fixture must be ready and sealed');
    const version = releases[tool];
    const base = `/api/terrapod/v1/binary-cache/${tool}/${version}`;
    const [manifest, signature, location] = await Promise.all([
      get(`${base}/sha256sums`).then(metadata),
      get(`${base}/sha256sums.sig`).then(metadata),
      get(`${base}/linux/amd64`),
    ]);
    if (location.status !== 302 || !location.headers.has('location')) {
      await location.body?.cancel();
      return error(502, 'Verified cache grant unavailable');
    }
    const grant = new URL(location.headers.get('location')!, origin);
    if (grant.origin !== origin || !grant.pathname.startsWith('/registry-objects/') || grant.username || grant.password) {
      return error(502, 'Unexpected cache grant origin or path');
    }
    const archive = await transport(grant, { redirect: 'manual' });
    const bytes = Number(archive.headers.get('content-length'));
    if (!archive.ok || !archive.body || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > maxArchive) {
      await archive.body?.cancel();
      return error(502, 'Verified cache archive unavailable or outside fixture size');
    }
    const prefix = new TextEncoder().encode(`${JSON.stringify({ tool, version, manifest, signature, key: VENDOR_KEYS[tool], bytes })}\n`);
    if (prefix.length > 48 * 1024) throw new Error('fixture metadata too large');
    const { readable, writable } = new FixedLengthStream(prefix.length + bytes);
    const pumping = (async () => {
      const writer = writable.getWriter();
      try { await writer.write(prefix); } finally { writer.releaseLock(); }
      await archive.body!.pipeTo(writable);
    })();
    void pumping.catch(() => {});
    const result = await runner(new Request('http://runner/check', { method: 'POST', body: readable }));
    if (result.ok) await pumping;
    return result;
  } catch {
    return error(502, 'Registry runner check could not complete');
  }
}

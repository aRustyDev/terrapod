import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { NextApiRequest, NextApiResponse } from 'next'
import { proxy } from './bff-proxy.ts'

// Pages API routes expose the Node response directly. Next 16.5 strips
// Content-Length from App Route Handler responses, even for unencoded bodies;
// download clients require the exact length of these signed objects.
export async function storageProxy(req: NextApiRequest, res: NextApiResponse): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    res.setHeader('allow', 'GET, HEAD, OPTIONS')
    res.status(405).end()
    return
  }
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) value.forEach((item) => headers.append(name, item))
    else if (value !== undefined) headers.set(name, value)
  }
  const host = headers.get('host') ?? 'localhost'
  const controller = new AbortController()
  res.on('close', () => { if (!res.writableFinished) controller.abort() })
  const request = new Request(`http://${host}${req.url ?? '/'}`, {
    method: req.method,
    headers,
    signal: controller.signal,
  })
  const upstream = await proxy(request)
  res.statusCode = upstream.status
  upstream.headers.forEach((value, name) => res.setHeader(name, value))
  // Preserve the byte count even for compressible content types.
  const cacheControl = upstream.headers.get('cache-control')
  res.setHeader('cache-control', cacheControl ? `${cacheControl}, no-transform` : 'no-transform')
  if (upstream.body && req.method !== 'HEAD') {
    await pipeline(Readable.fromWeb(upstream.body as import('node:stream/web').ReadableStream), res)
  } else res.end()
}

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import { gzipSync } from 'node:zlib'
import { storageProxy } from '../src/lib/storage-proxy.ts'
import type { NextApiRequest, NextApiResponse } from 'next'

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('no TCP address')
  return `http://127.0.0.1:${address.port}`
}

test('signed downloads retain length; encoded responses drop it; OPTIONS reaches the API', async () => {
  const body = Buffer.from('signed object '.repeat(300))
  const upstream = createServer((req, res) => {
    if (req.method === 'OPTIONS') { res.setHeader('access-control-allow-origin', '*'); res.end(); return }
    const compressed = req.url?.includes('encoded')
    const data = compressed ? gzipSync(body) : body
    res.setHeader('content-type', 'text/plain')
    res.setHeader('content-length', data.length)
    res.setHeader('cache-control', 'private')
    if (compressed) res.setHeader('content-encoding', 'gzip')
    res.end(data)
  })
  const front = createServer((req, res) => {
    void storageProxy(req as NextApiRequest, res as NextApiResponse)
  })
  const oldApi = process.env.API_URL
  try {
    process.env.API_URL = await listen(upstream)
    const url = await listen(front)
    const plain = await fetch(`${url}/api/v1/storage/get/plain`, { headers: { 'accept-encoding': 'gzip' } })
    assert.equal(plain.headers.get('content-length'), String(body.length))
    assert.equal(plain.headers.get('cache-control'), 'private, no-transform')
    assert.deepEqual(Buffer.from(await plain.arrayBuffer()), body)
    const encoded = await fetch(`${url}/api/v1/storage/get/encoded`)
    assert.equal(encoded.headers.get('content-length'), null)
    assert.equal(encoded.headers.get('content-encoding'), null)
    assert.deepEqual(Buffer.from(await encoded.arrayBuffer()), body)
    const options = await fetch(`${url}/api/v1/storage/get/plain`, { method: 'OPTIONS' })
    assert.equal(options.headers.get('access-control-allow-origin'), '*')
  } finally {
    if (oldApi === undefined) delete process.env.API_URL
    else process.env.API_URL = oldApi
    front.close()
    upstream.close()
  }
})

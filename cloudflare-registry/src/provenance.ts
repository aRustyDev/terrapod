import { createPublicKey, verify } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { HttpError, sealed, upstreamFetch, type RegistryEnv } from './core';

export type Provenance = { status: 'verified' | 'absent' | 'unavailable'; predicate?: string; mechanism?: string };
const keysURL = 'https://registry.npmjs.org/-/npm/v1/keys';
const maxKeys = 1024 * 1024;

// An unavailable trust endpoint is not evidence of a bad signature. A signature
// which names an absent key or fails verification is instead always fatal.
export async function verifyNpmProvenance(env: RegistryEnv, name: string, version: string, document: Record<string, any>): Promise<Provenance> {
  const dist = document.dist || {};
  const signatures = dist.signatures || [], integrity = dist.integrity || '';
  if (!Array.isArray(signatures)) throw new HttpError(502, 'Invalid npm signatures');
  if (!signatures.length || !integrity) return { status: 'absent' };
  if (typeof integrity !== 'string') throw new HttpError(502, 'Invalid npm integrity');
  if (sealed(env)) return { status: 'unavailable' };
  let keys: Record<string, string>;
  try {
    const response = await upstreamFetch(env, new URL(keysURL));
    if (!response.ok || !response.body) return { status: 'unavailable' };
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let raw = '', size = 0;
    try {
      while (true) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > maxKeys) throw new Error('key document too large'); raw += decoder.decode(value, { stream: true }); }
      raw += decoder.decode();
    } catch (error) { await reader.cancel(); throw error; } finally { reader.releaseLock(); }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed.keys)) return { status: 'unavailable' };
    keys = Object.fromEntries(parsed.keys.filter((k: any) => typeof k?.keyid === 'string' && typeof k?.key === 'string').map((k: any) => [k.keyid, k.key]));
  } catch { return { status: 'unavailable' }; }
  const message = Buffer.from(`${name}@${version}:${integrity}`);
  for (const signature of signatures) {
    if (typeof signature?.keyid !== 'string' || !Object.hasOwn(keys, signature.keyid)) throw new HttpError(502, 'npm signature key is not published by registry');
    let key;
    try {
      key = createPublicKey({ key: Buffer.from(keys[signature.keyid], 'base64'), format: 'der', type: 'spki' });
      if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return { status: 'unavailable' };
    } catch { return { status: 'unavailable' }; }
    if (typeof signature.sig !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(signature.sig)) throw new HttpError(502, 'Invalid npm registry signature');
    let valid = false;
    try { valid = verify('sha256', message, key, Buffer.from(signature.sig, 'base64')); } catch { /* invalid DER signature */ }
    if (!valid) throw new HttpError(502, 'Invalid npm registry signature');
  }
  return { status: 'verified', predicate: 'npm-registry-signature', mechanism: 'ECDSA P-256 registry signature over package version and integrity' };
}

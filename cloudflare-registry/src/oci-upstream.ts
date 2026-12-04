import { rejectUpstream } from './oci-diagnostics';
import { Buffer } from 'node:buffer';
import { sealed, upstreamFetch, type RegistryEnv } from './core';

// OCI_UPSTREAM_AUTH is a secret JSON object keyed by registry origin. Each
// entry may contain {username,password}, realms keyed by exact HTTPS token URL
// (with optional separately scoped {username,password}), and redirectOrigins.
// Every origin, including token and redirect origins, must also be in UPSTREAMS.
type Credential = { username?: string; password?: string };
type Realm = Credential & { service: string };
type Policy = Credential & { realms?: Record<string, Realm>; redirectOrigins?: string[] };
function configured(env: RegistryEnv, origin: string): Policy {
  const raw = env.OCI_UPSTREAM_AUTH;
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid OCI authentication configuration');
  const entry = (parsed as Record<string, unknown>)[origin];
  if (entry === undefined) return {};
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('Invalid OCI authentication configuration');
  return entry as Policy;
}
function basic(credential: Credential): string | undefined {
  if (credential.username === undefined && credential.password === undefined) return undefined;
  if (typeof credential.username !== 'string' || typeof credential.password !== 'string' || !credential.username || credential.username.includes(':') || /[\r\n]/.test(credential.username + credential.password)) throw new Error('Invalid OCI credentials');
  return `Basic ${Buffer.from(`${credential.username}:${credential.password}`).toString('base64')}`;
}
function challenge(header: string): { scheme: string; params: Record<string,string> } {
  if (header.length > 4096) throw new Error('Invalid upstream challenge');
  const match = /^\s*(Basic|Bearer)\s+(.+)$/i.exec(header);
  if (!match) throw new Error('Unsupported upstream challenge');
  const params: Record<string,string> = {};
  const pairs = match[2].split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/);
  for (const pair of pairs) {
    const field = /^\s*([a-zA-Z][a-zA-Z0-9_-]*)\s*=\s*"([^"\\\r\n]*)"\s*$/.exec(pair);
    if (!field || params[field[1].toLowerCase()] !== undefined) throw new Error('Invalid upstream challenge');
    params[field[1].toLowerCase()] = field[2];
  }
  return {scheme:match[1].toLowerCase(),params};
}
function safeOrigin(url: URL): boolean { return url.protocol === 'https:' && !url.username && !url.password && !url.hash; }

export function ociUpstream(env: RegistryEnv, registry: URL, repository: string) {
  // No parsing of credentials or construction of network requests when sealed.
  if (sealed(env)) throw new Error('Registry is sealed');
  const policy = configured(env, registry.origin);
  const registryBasic = basic(policy);
  let bearer: string | undefined;
  async function transport(url: URL, headers: Headers): Promise<Response> {
    return upstreamFetch(env, url, {headers});
  }
  async function discard(response: Response): Promise<void> { await response.body?.cancel().catch(() => {}); }
  async function redirect(response: Response, current: URL): Promise<Response> {
    for (let i=0; [301,302,303,307,308].includes(response.status); i++) {
      const location = response.headers.get('location');
      await discard(response);
      if (i >= 3) throw new Error('Too many upstream redirects');
      if (!location) throw new Error('Invalid upstream redirect');
      const target = new URL(location, current);
      if (!safeOrigin(target) || !Array.isArray(policy.redirectOrigins) || !policy.redirectOrigins.includes(target.origin)) throw new Error('Upstream redirect is not allowed');
      // Never forward registry or token-service credentials on redirects.
      response = await transport(target, new Headers());
      current = target;
    }
    return response;
  }
  return async (url: URL, init?: RequestInit): Promise<Response> => {
    if (url.origin !== registry.origin || !safeOrigin(url)) throw new Error('Invalid OCI upstream URL');
    const headers = new Headers(init?.headers);
    if (bearer) headers.set('Authorization', `Bearer ${bearer}`);
    let response = await transport(url, headers);
    if (response.status !== 401) return redirect(response, url);
    const header = response.headers.get('www-authenticate') || '';
    await discard(response);
    const auth = challenge(header);
    if (auth.scheme === 'basic') {
      if (!registryBasic) throw new Error('Upstream credentials unavailable');
      headers.set('Authorization', registryBasic);
    } else {
      const realm = new URL(auth.params.realm || '');
      const realmKey = realm.toString();
      const realms = policy.realms;
      if (!safeOrigin(realm) || realm.search || !realms || typeof realms !== 'object' || Array.isArray(realms) || !Object.hasOwn(realms,realmKey)) throw new Error('Token realm is not allowed');
      const realmCredentials = realms[realmKey];
      if (!realmCredentials || typeof realmCredentials !== 'object' || Array.isArray(realmCredentials)) throw new Error('Invalid token realm configuration');
      const service = auth.params.service;
      if (typeof realmCredentials.service !== 'string' || !/^[A-Za-z0-9._:-]{1,255}$/.test(realmCredentials.service) || service !== realmCredentials.service) throw new Error('Token service is not allowed');
      realm.searchParams.set('service',service);
      realm.searchParams.set('scope',`repository:${repository}:pull`);
      const tokenHeaders = new Headers();
      const realmBasic = basic(realmCredentials);
      if (realmBasic) tokenHeaders.set('Authorization',realmBasic);
      const tokenResponse = await transport(realm, tokenHeaders);
      // Never follow token-service redirects or leak credentials to their target.
      if (tokenResponse.status !== 200) await rejectUpstream('token',tokenResponse);
      const reader = tokenResponse.body?.getReader();
      const chunks: Uint8Array[] = []; let length = 0;
      try { while (reader) { const part = await reader.read(); if (part.done) break; length += part.value.byteLength; if (length > 65536) throw new Error('Token response too large'); chunks.push(part.value); } }
      finally { if (reader) { await reader.cancel().catch(() => {}); reader.releaseLock(); } }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {token?:unknown;access_token?:unknown};
      const token = body.token ?? body.access_token;
      if (typeof token !== 'string' || !token || token.length > 8192 || /[\r\n\s]/.test(token)) throw new Error('Invalid upstream token');
      bearer = token;
      headers.set('Authorization',`Bearer ${bearer}`);
    }
    response = await transport(url,headers);
    return redirect(response, url);
  };
}

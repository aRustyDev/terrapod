import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { bundleFromJSON } from '@sigstore/bundle';
import { TrustedRoot } from '@sigstore/protobuf-specs';
import { Verifier, toSignedEntity, toTrustMaterial } from '@sigstore/verify';
import { sealed, type RegistryEnv } from './core';
import { SIGSTORE_ROOT } from './sigstore-root';

const bundleType = 'application/vnd.dev.sigstore.bundle.v0.3+json';
const indexType = 'application/vnd.oci.image.index.v1+json';
const manifestType = 'application/vnd.oci.image.manifest.v1+json';
const digestPattern = /^sha256:[0-9a-f]{64}$/;
type Receipt = { status: 'not-configured' | 'none-published' | 'upstream-publisher'; identity?: string; issuer?: string; predicate?: string };
type Descriptor = { digest: string; size: number };
type Policy = { signer_identity: string; signer_issuer: string; require_attestation?: boolean };
type Fetch = (url: URL, init?: RequestInit) => Promise<Response>;

function descriptor(value: any): Descriptor {
  if (!value || !digestPattern.test(value.digest) || !Number.isSafeInteger(value.size) || value.size < 0) throw new Error('Invalid attestation descriptor');
  return value;
}

function expectedPolicy(env: RegistryEnv, origin: string): Policy | undefined {
  const config = JSON.parse(env.OCI_ATTESTATION_POLICIES ?? '{}');
  if (!config || Array.isArray(config) || typeof config !== 'object') throw new Error('Invalid OCI attestation policies');
  if (!Object.hasOwn(config, origin)) return undefined;
  const policy = config[origin];
  if (!policy || typeof policy.signer_identity !== 'string' || !policy.signer_identity.trim() ||
      typeof policy.signer_issuer !== 'string' || !policy.signer_issuer.trim() ||
      (policy.require_attestation !== undefined && typeof policy.require_attestation !== 'boolean')) throw new Error('Invalid OCI signer policy');
  return policy;
}

// The closure table records immutable digest edges independently of signer policy.
export async function eligibleMirrorManifest(env: RegistryEnv, origin: string, repository: string, digest: string): Promise<boolean> {
  const policy = expectedPolicy(env, origin);
  if (!policy?.require_attestation) return true;
  return await env.DB.prepare(mirrorSignerEvidenceSQL).bind(repository, policy.signer_identity, policy.signer_issuer, digest, repository, digest).first() !== null;
}

// Use the same predicate for reads and the fenced write that moves a tag.
const mirrorSignerEvidenceSQL = `
  SELECT 1 FROM oci_mirror_attestations a
  WHERE a.repository=? AND a.status='upstream-publisher' AND a.identity=? AND a.issuer=?
    AND a.digest IN (
      SELECT ? UNION ALL SELECT root_digest FROM oci_mirror_manifest_coverage
      WHERE repository=? AND digest=?
    ) LIMIT 1`;
export function tagEvidenceGuard(env: RegistryEnv, origin: string, repository: string, digest: string) {
  const policy = expectedPolicy(env, origin);
  return policy?.require_attestation
    ? {sql:' AND EXISTS (' + mirrorSignerEvidenceSQL + ')', args:[repository,policy.signer_identity,policy.signer_issuer,digest,repository,digest]}
    : {sql:'',args:[]};
}

function verify(bundle: any, digest: string, policy: Policy): Receipt {
  if (Date.now() >= Date.parse('2027-04-22T19:27:31Z')) throw new Error('Sigstore trust root requires refresh');
  if (bundle.mediaType !== bundleType || bundle.dsseEnvelope?.payloadType !== 'application/vnd.in-toto+json') throw new Error('Expected a Sigstore DSSE envelope');
  const entity = toSignedEntity(bundleFromJSON(bundle));
  const signer = new Verifier(toTrustMaterial(TrustedRoot.fromJSON(SIGSTORE_ROOT)), {tlogThreshold: 1, ctlogThreshold: 1}).verify(entity);
  const identity = signer.identity?.subjectAlternativeName, issuer = signer.identity?.extensions?.issuer;
  if (identity !== policy.signer_identity || issuer !== policy.signer_issuer) throw new Error('Unexpected OCI signer');
  const statement = JSON.parse(Buffer.from(bundle.dsseEnvelope.payload, 'base64').toString('utf8'));
  if (statement._type !== 'https://in-toto.io/Statement/v1' || typeof statement.predicateType !== 'string' || !statement.predicateType ||
      !Array.isArray(statement.subject) || !statement.subject.some((s: any) => s?.digest?.sha256 === digest.slice(7))) throw new Error('Unexpected OCI attestation subject');
  return {status:'upstream-publisher', identity, issuer, predicate:statement.predicateType};
}

export function mirrorAttestor(env: RegistryEnv, origin: URL, repository: string, fetch: Fetch) {
  if (sealed(env)) throw new Error('Sealed registry cannot acquire attestations');
  const policy = expectedPolicy(env, origin.origin);
  const base = new URL('/v2/' + repository + '/', origin);
  let remaining = 8 * 1024 * 1024;
  let requests = 0;
  async function document(path: string, max: number, expected?: Descriptor, optional = false) {
    const limit = Math.min(max, remaining);
    if (++requests > 40 || limit <= 0 || (expected && expected.size > limit)) throw new Error('OCI attestation budget exceeded');
    const response = await fetch(new URL(path, base), {headers:{Accept: indexType + ', ' + manifestType + ', application/octet-stream'}});
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      if (optional && (response.status === 404 || (path.startsWith('referrers/') && response.status === 405))) return null;
      throw new Error('OCI attestation resource unavailable');
    }
    const reader = response.body.getReader(), chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > limit) throw new Error('OCI attestation exceeds size limit');
        chunks.push(part.value);
      }
    } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    remaining -= size;
    const bytes = Buffer.concat(chunks);
    if (expected && (size !== expected.size || 'sha256:' + createHash('sha256').update(bytes).digest('hex') !== expected.digest)) throw new Error('OCI attestation descriptor mismatch');
    const parsed = JSON.parse(bytes.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid OCI attestation document');
    return parsed;
  }
  return async function attest(digest: string): Promise<Receipt> {
    if (!policy) return {status:'not-configured'};
    const tag = digest.replace(':','-');
    for (const path of ['referrers/' + digest, 'manifests/' + tag, 'manifests/' + tag + '.sig']) {
      const index = await document(path, 256 * 1024, undefined, true);
      if (!index) continue;
      if (index.schemaVersion !== 2 || !Array.isArray(index.manifests) || index.manifests.length > 16) throw new Error('Unsupported OCI attestation index');
      let published = false;
      for (const entry of index.manifests) {
        const d = descriptor(entry);
        const manifest = await document('manifests/' + d.digest, 256 * 1024, d);
        if (manifest.schemaVersion !== 2 || !Array.isArray(manifest.layers)) throw new Error('Malformed OCI referrer');
        const layers = manifest.layers.filter((l: any) => l?.mediaType === bundleType);
        if (!layers.length && manifest.artifactType !== bundleType && entry.artifactType !== bundleType) continue;
        published = true;
        if (manifest.subject && manifest.subject.digest !== digest) throw new Error('Unexpected OCI referrer subject');
        for (const layer of layers) {
          const l = descriptor(layer);
          const bundle = await document('blobs/' + l.digest, 2 * 1024 * 1024, l);
          try { return verify(bundle, digest, policy); } catch { /* Another published bundle may verify. */ }
        }
      }
      if (published) throw new Error('Published OCI attestations did not verify');
    }
    if (policy.require_attestation) throw new Error('Required OCI attestation missing');
    return {status:'none-published'};
  };
}

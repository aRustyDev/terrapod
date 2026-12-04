import { Verifier, toSignedEntity, toTrustMaterial } from '@sigstore/verify';
import { bundleFromJSON } from '@sigstore/bundle';
import { TrustedRoot } from '@sigstore/protobuf-specs';
import { SIGSTORE_ROOT } from './sigstore-root';
import { createPublicKey, verify } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { HttpError, sealed, upstreamFetch, type RegistryEnv } from './core';

export type Provenance = { status: 'verified' | 'absent' | 'unavailable'; predicate?: string; mechanism?: string; identity?: string; issuer?: string };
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

// Decode Sigstore's DER UTF8String certificate claim; do not accept malformed DER.
function oidText(signer: any, suffix: number): string | null {
  const oid = `1.3.6.1.4.1.57264.1.${suffix}`;
  const matches = signer.identity?.oids?.filter((v: any) => v.oid?.id?.join('.') === oid) ?? [];
  if (matches.length !== 1) return null;
  const bytes = Buffer.from(matches[0].value); if (bytes.length < 2 || bytes[0] !== 12) return null;
  let length = bytes[1], offset = 2;
  if (length & 128) { const n = length & 127; if (n < 1 || n > 2 || bytes.length < 2+n || bytes[2] === 0) return null; length = 0; for (let i=0;i<n;i++) length = length*256+bytes[2+i]; if (length < 128) return null; offset += n; }
  if (offset + length !== bytes.length) return null;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(offset)); } catch { return null; }
}
function publisherMatches(signer: any, publisher: any): boolean {
  if (!publisher || typeof publisher !== 'object') return false;
  const issuer = signer.identity?.extensions?.issuer, identity = signer.identity?.subjectAlternativeName;
  const repo = oidText(signer, 12), sha = oidText(signer, 13), ref = oidText(signer, 14), config = oidText(signer, 18);
  if (publisher.kind === 'GitHub') {
    if (typeof publisher.repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(publisher.repository) || typeof publisher.workflow !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(publisher.workflow)) return false;
    const trigger = oidText(signer, 20);
    return issuer === 'https://token.actions.githubusercontent.com' && repo === `https://github.com/${publisher.repository}` && !!trigger && !['pull_request_target','issue_comment'].includes(trigger) && [sha, ref].some(s => !!s && config === `https://github.com/${publisher.repository}/.github/workflows/${publisher.workflow}@${s}`);
  }
  if (publisher.kind === 'GitLab') {
    if (typeof publisher.repository !== 'string' || !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/.test(publisher.repository) || typeof publisher.workflow_filepath !== 'string' || !/^[A-Za-z0-9_./-]+$/.test(publisher.workflow_filepath) || publisher.workflow_filepath.split('/').some((s: string) => s === '..' || s === '.')) return false;
    return issuer === 'https://gitlab.com' && repo === `https://gitlab.com/${publisher.repository}` && !!sha && !!ref && [sha,ref].some(s => config === `https://gitlab.com/${publisher.repository}//${publisher.workflow_filepath}@${s}`);
  }
  if (publisher.kind === 'Google') return typeof publisher.email === 'string' && issuer === 'https://accounts.google.com' && identity === publisher.email;
  if (publisher.kind === 'CircleCI') {
    const uuid = /^[a-fA-F0-9-]{36}$/;
    if (!uuid.test(publisher.project_id || '') || !uuid.test(publisher.pipeline_definition_id || '')) return false;
    return issuer === 'https://oidc.circleci.com' && oidText(signer, 9) === `https://circleci.com/api/v2/projects/${publisher.project_id}/pipeline-definitions/${publisher.pipeline_definition_id}` && (publisher.vcs_origin == null || repo === publisher.vcs_origin) && (publisher.vcs_ref == null || ref === publisher.vcs_ref);
  }
  return false;
}
export type PypiCoordinates = { project: string; version: string; filename: string; key: string };
export function parsePypiDistribution(filename: string): PypiCoordinates | null {
  const norm = (v: string) => v.toLowerCase().replace(/[-_.]+/g, '-');
  if (filename.endsWith('.whl')) {
    const parts = filename.slice(0,-4).split('-');
    if ((parts.length !== 5 && parts.length !== 6) || parts.some(p => !/^[A-Za-z0-9_.+]+$/.test(p))) return null;
    const project = norm(parts[0]), version = parts[1].toLowerCase();
    return { project, version, filename, key: [project, version, ...parts.slice(2)].join('|') };
  }
  if (!filename.endsWith('.tar.gz')) return null;
  const stem = filename.slice(0,-7), i = stem.lastIndexOf('-');
  if (i <= 0 || !/^[A-Za-z0-9_.+-]+$/.test(stem)) return null;
  const project = norm(stem.slice(0,i)), version = stem.slice(i+1).toLowerCase();
  return { project, version, filename, key: `${project}|${version}|sdist` };
}

// The index's advertised URL is mandatory for provenance. Its project and
// filename must match this exact file; version comes from that URL, not a guess.
export async function verifyPypiProvenance(env: RegistryEnv, coordinates: PypiCoordinates, sha256: string, advertised: unknown): Promise<Provenance> {
  const { project: name, filename, version } = coordinates;
  if (advertised == null) return { status: 'absent' };
  if (typeof advertised !== 'string') throw new HttpError(502, 'Invalid PyPI provenance URL');
  let url: URL;
  try { url = new URL(advertised); } catch { throw new HttpError(502, 'Invalid PyPI provenance URL'); }
  const parts = url.pathname.split('/');
  if (url.origin !== 'https://pypi.org' || url.username || url.password || url.search || url.hash || parts.length !== 6 || parts[1] !== 'integrity' || parts[2] !== name || !/^[A-Za-z0-9._+!-]+$/.test(parts[3]) || parts[4] !== filename || parts[5] !== 'provenance' || parts[3].toLowerCase() !== version) throw new HttpError(502, 'Invalid PyPI provenance URL');
  if (sealed(env)) return { status: 'unavailable' };
  let response: Response;
  try { response = await upstreamFetch(env, url); } catch { return { status: 'unavailable' }; }
  if (!response.ok || !response.body) return { status: 'unavailable' };
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let text = '', bytes = 0;
  try {
    while (true) { const { done, value } = await reader.read(); if (done) break; bytes += value.length; if (bytes > 2 * 1024 * 1024) throw new HttpError(502, 'PyPI provenance too large'); text += decoder.decode(value, { stream: true }); }
    text += decoder.decode();
  } catch (error) { await reader.cancel(); throw error; } finally { reader.releaseLock(); }
  let doc: any;
  try { doc = JSON.parse(text); } catch { throw new HttpError(502, 'Invalid PyPI provenance JSON'); }
  if (!doc || doc.version !== 1 || !Array.isArray(doc.attestation_bundles) || !doc.attestation_bundles.length || doc.attestation_bundles.some((b: any) => !b || typeof b.publisher !== 'object' || !b.publisher || !Array.isArray(b.attestations) || !b.attestations.length)) throw new HttpError(502, 'Invalid PyPI provenance');
  if (Date.now() >= Date.parse('2027-04-22T19:27:31Z')) return { status: 'unavailable' };
  for (const group of doc.attestation_bundles) for (const attestation of group.attestations) {
    try {
      const material = attestation.verification_material, envelope = attestation.envelope;
      if (attestation.version !== 1 || !material?.certificate || !Array.isArray(material.transparency_entries) || !material.transparency_entries.length || !envelope?.statement || !envelope.signature) continue;
      const bundle = bundleFromJSON({ mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json', verificationMaterial: { certificate: { rawBytes: material.certificate }, tlogEntries: material.transparency_entries }, dsseEnvelope: { payload: envelope.statement, payloadType: 'application/vnd.in-toto+json', signatures: [{ sig: envelope.signature }] } });
      const signer = new Verifier(toTrustMaterial(TrustedRoot.fromJSON(SIGSTORE_ROOT)), { tlogThreshold: 1, ctlogThreshold: 1 }).verify(toSignedEntity(bundle));
      const identity = signer.identity?.subjectAlternativeName, issuer = signer.identity?.extensions?.issuer;
      if (!identity || !issuer || !publisherMatches(signer, group.publisher)) continue;
      const statement = JSON.parse(Buffer.from(envelope.statement, 'base64').toString('utf8'));
      if (statement._type !== 'https://in-toto.io/Statement/v1' || !['https://slsa.dev/provenance/v1', 'https://docs.pypi.org/attestations/publish/v1'].includes(statement.predicateType) || !Array.isArray(statement.subject) || statement.subject.length !== 1 || typeof statement.subject[0]?.name !== 'string' || parsePypiDistribution(statement.subject[0].name)?.key !== coordinates.key || typeof statement.subject[0]?.digest?.sha256 !== 'string' || statement.subject[0].digest.sha256.toLowerCase() !== sha256.toLowerCase()) continue;
      return { status: 'verified', predicate: statement.predicateType, mechanism: 'PEP 740 / Sigstore', identity, issuer };
    } catch { /* Other attestations can satisfy the policy. */ }
  }
  throw new HttpError(502, 'PyPI attestations did not verify');
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
const dir = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(await readFile(join(dir, 'fixtures/pypi-provenance.json'), 'utf8'));
const digest = 'c022f7bc771545463fdcbb019160b86b87a6048c9a9edb7d541824593d64a1c8';
const code = `import { verifyPypiProvenance, parsePypiDistribution } from './src/provenance';
export default { async fetch(request) { const input=await request.json(); const env={ CACHE_ONLY:'false', UPSTREAMS:'https://pypi.org', UPSTREAM:{fetch:async()=>Response.json(input.fixture)} }; try { return Response.json(await verifyPypiProvenance(env, parsePypiDistribution(input.filename || 'pypi_attestations-0.0.31-py3-none-any.whl'), input.digest, input.url || 'https://pypi.org/integrity/pypi-attestations/0.0.31/pypi_attestations-0.0.31-py3-none-any.whl/provenance')); } catch(e) { return new Response(e.message,{status:e.status || 500}); } } };`;

test('Worker verifies PyPI Sigstore bundle and rejects tampering and wrong digest', async () => {
  const built = await build({ stdin: { contents: code, resolveDir: join(dir, '..'), sourcefile: 'pypi-proof.ts', loader: 'ts' }, bundle: true, write: false, platform: 'node', format: 'esm', external: ['node:*'], banner: { js: "import * as __sigstoreCrypto from 'node:crypto'; import * as __sigstoreUtil from 'node:util'; const require = (name) => name === 'crypto' ? __sigstoreCrypto : name === 'util' ? __sigstoreUtil : (() => { throw new Error('unsupported: '+name) })();" } });
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: [{ type: 'ESModule', path: 'proof.mjs', contents: built.outputFiles[0].text }], compatibilityDate: '2026-11-25', compatibilityFlags: ['nodejs_compat'] }));
  try {
    const call = (input) => mf.dispatchFetch('http://local/', { method: 'POST', body: JSON.stringify(input) });
    let res = await call({ fixture, digest }); assert.equal(res.status, 200); const result = await res.json(); assert.equal(result.status, 'verified'); assert.match(result.identity, /pypi-attestations/); assert.equal(result.issuer, 'https://token.actions.githubusercontent.com');
    res = await call({ fixture, digest: '0'.repeat(64) }); assert.equal(res.status, 502);
    const tampered = structuredClone(fixture); tampered.attestation_bundles.forEach(b => b.attestations.forEach(a => { a.envelope.signature = 'AAAA'; }));
    res = await call({ fixture: tampered, digest }); assert.equal(res.status, 502);
    const noProof = structuredClone(fixture); noProof.attestation_bundles.forEach(b => b.attestations.forEach(a => { a.verification_material.transparency_entries = []; }));
    res = await call({ fixture: noProof, digest }); assert.equal(res.status, 502);
    const badCertificate = structuredClone(fixture); badCertificate.attestation_bundles.forEach(b => b.attestations.forEach(a => { a.verification_material.certificate = 'AAAA'; }));
    res = await call({ fixture: badCertificate, digest }); assert.equal(res.status, 502);
    const wrongPublisher = structuredClone(fixture); wrongPublisher.attestation_bundles[0].publisher.repository = 'attacker/project';
    res = await call({ fixture: wrongPublisher, digest }); assert.equal(res.status, 502);
    const wrongWorkflow = structuredClone(fixture); wrongWorkflow.attestation_bundles[0].publisher.workflow = 'attacker.yml';
    res = await call({ fixture: wrongWorkflow, digest }); assert.equal(res.status, 502);
    res = await call({ fixture: { version: 1, attestation_bundles: [] }, digest }); assert.equal(res.status, 502);
    res = await call({ fixture, digest, url: 'https://evil.example/integrity/pypi-attestations/0.0.31/pypi_attestations-0.0.31-py3-none-any.whl/provenance' }); assert.equal(res.status, 502);
    res = await call({ fixture, digest, filename: 'other-0.0.31-py3-none-any.whl', url: 'https://pypi.org/integrity/pypi-attestations/0.0.31/other-0.0.31-py3-none-any.whl/provenance' }); assert.equal(res.status, 502);
    const wrongVersion = structuredClone(fixture); wrongVersion.attestation_bundles[0].attestations[0].version = 2;
    res = await call({ fixture: wrongVersion, digest }); assert.equal(res.status, 502);
  } finally { await mf.dispose(); }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { authorization, workerFixture } from './worker.mjs';

const hash = b => 'sha256:' + createHash('sha256').update(b).digest('hex');
const json = value => Buffer.from(JSON.stringify(value));
const descriptor = (mediaType, b) => ({mediaType, size:b.length, digest:hash(b)});
const manifestType = 'application/vnd.oci.image.manifest.v1+json';
const bundleType = 'application/vnd.dev.sigstore.bundle.v0.3+json';
const origin = 'https://registry.example';
const policy = {
  signer_identity: 'https://github.com/pypi/pypi-attestations/.github/workflows/release.yml@refs/tags/v0.0.31',
  signer_issuer:'https://token.actions.githubusercontent.com', require_attestation:true
};
const bindings = p => ({CACHE_ONLY:'false', UPSTREAMS:origin, OCI_UPSTREAMS:origin, OCI_ATTESTATION_POLICIES:JSON.stringify({[origin]:p})});
const provenance = JSON.parse(await readFile(new URL('./fixtures/pypi-provenance.json',import.meta.url)));
const a = provenance.attestation_bundles[0].attestations[0];
const signed = {
  mediaType:bundleType,
  verificationMaterial:{certificate:{rawBytes:a.verification_material.certificate}, tlogEntries:a.verification_material.transparency_entries},
  dsseEnvelope:{payloadType:'application/vnd.in-toto+json', payload:a.envelope.statement, signatures:[{sig:a.envelope.signature}]}
};
const realDigest = 'sha256:c022f7bc771545463fdcbb019160b86b87a6048c9a9edb7d541824593d64a1c8';
const config = Buffer.from('config');
const image = json({schemaVersion:2,mediaType:manifestType,config:descriptor('application/octet-stream',config),layers:[]});

function transport(subject, bundle, bare = false) {
  const layer = json(bundle);
  const referrer = json({schemaVersion:2, subject:{digest:subject}, layers:[descriptor(bundleType,layer)]});
  const index = json({schemaVersion:2, manifests:[descriptor(manifestType,referrer)]});
  return req => {
    const path = new URL(req.url).pathname.replace('/v2/team/image/','');
    if (path === (bare ? 'manifests/'+subject.replace(':','-') : 'referrers/'+subject)) return new Response(index);
    if (path === 'manifests/'+hash(referrer)) return new Response(referrer);
    if (path === 'blobs/'+hash(layer)) return new Response(layer);
    if (path === 'manifests/'+hash(image)) return new Response(image,{headers:{'content-type':manifestType}});
    if (path === 'blobs/'+hash(config)) return new Response(config);
    return new Response(null,{status:404});
  };
}

test('OCI discovery binds a real DSSE signature to issuer, identity and requested digest', async () => {
  for (const scenario of ['good','signature','issuer','identity','subject']) {
    const bundle = structuredClone(signed), p = {...policy};
    if (scenario === 'signature') bundle.dsseEnvelope.signatures[0].sig = 'AAAA';
    if (scenario === 'issuer') p.signer_issuer += '/other';
    if (scenario === 'identity') p.signer_identity += '/other';
    const digest = scenario === 'subject' ? hash(image) : realDigest;
    const {mf} = await workerFixture({entry:'test/fixtures/oci-attestation-worker.ts', bindings:bindings(p), serviceBindings:{UPSTREAM:transport(digest,bundle,true)}});
    try {
      const r = await mf.dispatchFetch('https://fixture/'+digest);
      assert.equal(r.status,scenario === 'good' ? 200 : 422,scenario);
      if (r.ok) assert.deepEqual(await r.json(),{status:'upstream-publisher',identity:p.signer_identity,issuer:p.signer_issuer,predicate:'https://docs.pypi.org/attestations/publish/v1'});
    } finally { await mf.dispose(); }
  }
});

test('OCI admission records optional absence atomically and rejects broken evidence or required absence; sealed reads have zero egress', async () => {
  for (const scenario of ['optional','required','tampered','sealed']) {
    let calls = 0;
    const {mf,db,artifacts} = await workerFixture({bindings:{...bindings({...policy,require_attestation:scenario==='required'}),CACHE_ONLY:scenario==='sealed'?'true':'false'}, serviceBindings:{UPSTREAM:req => {
      calls++;
      if (scenario==='tampered') return transport(hash(image),signed)(req);
      const path = new URL(req.url).pathname;
      if (path.endsWith('/manifests/'+hash(image))) return new Response(image,{headers:{'content-type':manifestType}});
      if (path.endsWith('/blobs/'+hash(config))) return new Response(config);
      return new Response(null,{status:404});
    }}});
    try {
      const r = await mf.dispatchFetch('https://fixture/v2/registry.example/team/image/manifests/'+hash(image),{headers:authorization('reader')});
      assert.equal(r.status, scenario==='optional'?200:scenario==='sealed'?404:400,scenario);
      const receipt = await db.prepare('SELECT status FROM oci_mirror_attestations').first();
      assert.equal(receipt?.status, scenario==='optional'?'none-published':undefined);
      if (!receipt) assert.equal((await artifacts.list()).objects.length,0);
      if (scenario==='sealed') assert.equal(calls,0);
    } finally { await mf.dispose(); }
  }
});

// The offline fixture contains a signed OCI index, a Fulcio-style certificate,
// one SCT, Rekor inclusion proof and signed entry timestamp. Only public
// verification material is retained. The test substitutes its isolated trust
// root at bundle-build time; the deployed Worker always uses SIGSTORE_ROOT.
const signedIndex = JSON.parse(await readFile(new URL('./fixtures/oci-signed-index.json',import.meta.url)));
const fixtureTrust = {name:'isolated-sigstore-trust', setup(build) {
  build.onResolve({filter:/^\.\/sigstore-root$/}, () => ({path:'trust',namespace:'fixture'}));
  build.onLoad({filter:/.*/,namespace:'fixture'}, () => ({contents:'export const SIGSTORE_ROOT = '+JSON.stringify(signedIndex.trustRoot)}));
}};

test('required signer accepts a signed index and its unsigned child after sealing, and rejects another signer', async () => {
  const root = json(signedIndex.index), digest = hash(root), child = hash(image);
  const p = {require_attestation:true, signer_identity:signedIndex.identity, signer_issuer:signedIndex.issuer};
  const calls = [];
  const {mf,db,updateBindings} = await workerFixture({bindings:bindings(p), buildPlugins:[fixtureTrust], serviceBindings:{UPSTREAM:req => {
    const path = new URL(req.url).pathname;
    calls.push(path);
    if (path.endsWith('/manifests/latest') || path.endsWith('/manifests/'+digest)) return new Response(root,{headers:{'content-type':signedIndex.index.mediaType}});
    return transport(digest,signedIndex.bundle)(req);
  }}});
  try {
    const get = (ref,method='GET') => mf.dispatchFetch('https://fixture/v2/registry.example/team/image/manifests/'+ref,{method,headers:authorization('reader')});
    assert.equal((await get('latest')).status,200);
    assert.equal((await db.prepare('SELECT status FROM oci_mirror_attestations WHERE digest=?').bind(digest).first()).status,'upstream-publisher');
    assert.equal(await db.prepare('SELECT 1 FROM oci_mirror_attestations WHERE digest=?').bind(child).first(),null);
    assert.equal((await db.prepare('SELECT root_digest FROM oci_mirror_manifest_coverage WHERE digest=?').bind(child).first()).root_digest,digest);
    assert.ok(!calls.some(url => url.endsWith('/referrers/'+child)));
    const before = calls.length;
    await updateBindings({CACHE_ONLY:'true'});
    for (const ref of ['latest',digest,child]) for (const method of ['GET','HEAD']) assert.equal((await get(ref,method)).status,200);
    for (const mismatch of [{signer_identity:'other'},{signer_issuer:'other'}]) {
      await updateBindings({...bindings({...p,...mismatch}),CACHE_ONLY:'true'});
      for (const ref of ['latest',digest,child]) for (const method of ['GET','HEAD']) assert.equal((await get(ref,method)).status,404);
    }
    assert.equal(calls.length,before);
  } finally { await mf.dispose(); }
});

test('cached tag, digest and HEAD require persisted matching evidence after policy changes', async () => {
  const digest = hash(image); let calls = 0;
  const {mf,db,updateBindings} = await workerFixture({bindings:{...bindings(policy),OCI_ATTESTATION_POLICIES:'{}'},serviceBindings:{UPSTREAM:req => {
    calls++;
    if (new URL(req.url).pathname.endsWith('/manifests/latest')) return new Response(image,{headers:{'content-type':manifestType}});
    return transport(digest,signed)(req);
  }}});
  try {
    const get = (ref,method='GET') => mf.dispatchFetch('https://fixture/v2/registry.example/team/image/manifests/'+ref,{method,headers:authorization('reader')});
    assert.equal((await get('latest')).status,200);
    assert.equal((await db.prepare('SELECT status FROM oci_mirror_attestations').first()).status,'not-configured');
    const before=calls;
    await updateBindings({...bindings(policy),CACHE_ONLY:'true'});
    for (const state of ['not-configured','legacy']) {
      if (state==='legacy') await (await mf.getD1Database('DB')).prepare('DELETE FROM oci_mirror_attestations').run();
      for (const ref of ['latest',digest]) for (const method of ['GET','HEAD']) assert.equal((await get(ref,method)).status,404);
    }
    assert.equal(calls,before);
  } finally { await mf.dispose(); }
});

test('warm policy upgrade promotes cached bytes, bypasses stale TTL and preserves an eligible tag on refused refresh', async () => {
  const root = json(signedIndex.index), digest = hash(root), child = hash(image);
  const unrelated = json({...JSON.parse(image),annotations:{fixture:'unsigned target'}});
  const denied = hash(unrelated);
  const p = {require_attestation:true, signer_identity:signedIndex.identity, signer_issuer:signedIndex.issuer};
  let latest = root;
  const paths = [];
  const {mf,updateBindings} = await workerFixture({bindings:{...bindings(p),OCI_ATTESTATION_POLICIES:'{}'},buildPlugins:[fixtureTrust],serviceBindings:{UPSTREAM:req => {
    const path = new URL(req.url).pathname;
    paths.push(path);
    if (path.endsWith('/manifests/latest')) return new Response(latest,{headers:{'content-type':latest===root?signedIndex.index.mediaType:manifestType}});
    if (path.endsWith('/manifests/'+digest)) return new Response(root,{headers:{'content-type':signedIndex.index.mediaType}});
    if (path.endsWith('/manifests/'+denied)) return new Response(unrelated,{headers:{'content-type':manifestType}});
    return transport(digest,signedIndex.bundle)(req);
  }}});
  try {
    const get = (ref,method='GET') => mf.dispatchFetch('https://fixture/v2/registry.example/team/image/manifests/'+ref,{method,headers:authorization('reader')});
    assert.equal((await get('latest')).status,200);
    assert.equal((await get(denied)).status,200);
    let db=await mf.getD1Database('DB');
    await db.batch([db.prepare('DELETE FROM oci_mirror_attestations'),db.prepare('DELETE FROM oci_mirror_manifest_coverage')]);
    latest = unrelated;
    await updateBindings({...bindings(p),OCI_MIRROR_TAG_TTL_SECONDS:'0'});
    paths.length=0;
    const pinned = await get('latest','HEAD');
    assert.equal(pinned.status,200);
    assert.equal(pinned.headers.get('Docker-Content-Digest'),digest);
    assert.ok(!paths.some(s=>s.endsWith('/manifests/latest')));
    db=await mf.getD1Database('DB');
    await db.batch([db.prepare('DELETE FROM oci_mirror_attestations'),db.prepare('DELETE FROM oci_mirror_manifest_coverage')]);
    latest = root;
    await updateBindings({...bindings(p),OCI_MIRROR_TAG_TTL_SECONDS:'86400'});
    db=await mf.getD1Database('DB');
    paths.length=0;
    assert.equal((await get('latest','HEAD')).status,200);
    assert.ok(paths.some(s=>s.endsWith('/manifests/latest')));
    assert.ok(paths.some(s=>s.endsWith('/referrers/'+digest)));
    assert.ok(!paths.some(s=>s.endsWith('/manifests/'+child) || s.endsWith('/manifests/'+digest) || s.endsWith('/blobs/'+hash(config))));
    assert.equal((await db.prepare('SELECT root_digest FROM oci_mirror_manifest_coverage WHERE digest=?').bind(child).first()).root_digest,digest);

    // A rotated signer policy can restore a child through its signed ancestor.
    await db.prepare("UPDATE oci_mirror_attestations SET issuer='previous issuer' WHERE digest=?").bind(digest).run();
    paths.length=0;
    assert.equal((await get(child)).status,200);
    assert.ok(paths.some(s=>s.endsWith('/referrers/'+digest)));
    assert.equal((await db.prepare('SELECT issuer FROM oci_mirror_attestations WHERE digest=?').bind(digest).first()).issuer,p.signer_issuer);

    latest=unrelated;
    await db.prepare('UPDATE oci_mirror_tag_refreshes SET checked_at=0').run();
    paths.length=0;
    assert.equal((await get('latest')).headers.get('docker-content-digest'),digest);
    assert.ok(paths.some(s=>s.endsWith('/referrers/'+denied)));
    assert.equal((await db.prepare("SELECT digest FROM oci_tags WHERE tag='latest'").first()).digest,digest);
    await updateBindings({...bindings(p),CACHE_ONLY:'true'});
    const count=paths.length;
    assert.equal((await get(child,'HEAD')).status,200);
    assert.equal((await get(denied,'HEAD')).status,404);
    assert.equal(paths.length,count);
  } finally { await mf.dispose(); }
});

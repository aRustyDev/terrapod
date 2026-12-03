import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { importBundle, verifyBundle, SOURCE_COMMIT, encryptEnvelope, decryptEnvelope } from './import.mjs';

function dbAdapter(sqlite) { return {prepare(sql) { return {bind(...args) { return {first: async () => sqlite.prepare(sql).get(...args) ?? null, all: async () => ({results:sqlite.prepare(sql).all(...args)}), run: async () => sqlite.prepare(sql).run(...args)}; }}; }, async batch(statements) { sqlite.exec('BEGIN'); try { for (const s of statements) await s.run(); sqlite.exec('COMMIT'); } catch(e) { sqlite.exec('ROLLBACK'); throw e; } }}; }
function bucket() { const objects = new Map(); return {objects, async put(k,v) {objects.set(k,Buffer.from(v));}, async get(k) {const v = objects.get(k); return v ? {arrayBuffer: async () => v} : null;}}; }
const broker = {async fetch(url,options) {const {context,wrapped} = JSON.parse(options.body); const key = url.endsWith('/wrap') ? randomBytes(32).toString('base64url') : Buffer.from(wrapped,'base64url').toString().split(':')[1]; return Response.json({key,wrapped:Buffer.from(`${context}:${key}`).toString('base64url')});}};

test('offline import, verification, interruption retry and tampering',async () => {
 const dir = await mkdtemp(join(tmpdir(),'recovery-')); const sqlite = new DatabaseSync(':memory:');
 try {
  for (const file of (await readdir(new URL('../migrations/',import.meta.url))).filter(f => f.endsWith('.sql')).sort()) sqlite.exec(await readFile(new URL(`../migrations/${file}`,import.meta.url),'utf8'));
  await mkdir(join(dir,'objects')); const bytes = Buffer.from('{"version":4,"serial":1,"lineage":"abc"}'); const sha = createHash('sha256').update(bytes).digest('hex'); await writeFile(join(dir,'objects',sha),bytes);
  const id = n => `${n}-00000000-0000-4000-8000-000000000001`;
  const manifest = {schemaVersion:1,sourceCommit:SOURCE_COMMIT,checkpoint:{sequence:1,committedAt:2},workspaces:[{id:id('ws'),name:'test',currentVersionId:id('sv'),lockOwner:null,fence:2,stateDiverged:false,createdAt:1,states:[{id:id('sv'),serial:1,lineage:'abc',sha256:sha,createdAt:1,committedAt:2,deletedAt:null}],configurations:[{id:id('cv'),sha256:sha,createdAt:1}]}]};
  await writeFile(join(dir,'manifest.json'),JSON.stringify(manifest));
  const db = dbAdapter(sqlite), state = bucket(), artifacts = bucket(), args = {bundleDir:dir,db,state,artifacts,broker};
  let first = true; const realBatch = db.batch; db.batch = async s => {if (first) {first = false; throw Error('interrupted');} return realBatch(s);};
  await assert.rejects(importBundle(args),/interrupted/); assert.equal(sqlite.prepare('SELECT count(*) n FROM workspaces').get().n,0);
  await importBundle(args); await importBundle(args); await verifyBundle(args);
  manifest.workspaces[0].states[0].serial = 2; await writeFile(join(dir,'manifest.json'),JSON.stringify(manifest)); await assert.rejects(verifyBundle(args),/State metadata mismatch/);
  manifest.workspaces[0].states[0].serial = 1; manifest.workspaces[0].states[0].lineage = 'wrong'; await writeFile(join(dir,'manifest.json'),JSON.stringify(manifest)); await assert.rejects(verifyBundle(args),/State metadata mismatch/);
  manifest.workspaces[0].states[0].lineage = 'abc'; await writeFile(join(dir,'manifest.json'),JSON.stringify(manifest));
  const row = sqlite.prepare('SELECT object_key FROM state_versions').get(); state.objects.set(row.object_key,Buffer.from('tampered')); await assert.rejects(verifyBundle(args),/envelope/i);
 } finally {sqlite.close(); await rm(dir,{recursive:true,force:true});}
});

test('envelope spans frames and authenticates terminator',() => { const key=randomBytes(32).toString('base64url'), value=randomBytes(65537), encrypted=encryptEnvelope(value,key); assert.deepEqual(decryptEnvelope(encrypted,key),value); assert.throws(() => decryptEnvelope(encrypted.subarray(0,-1),key)); });

test('PoC download decoder reads imported envelope', async () => {
 const { plaintext } = await import('../src/envelope.ts');
 for (const length of [1,65536,65537]) {
  const key = randomBytes(32).toString('base64url'), bytes = randomBytes(length), encrypted = encryptEnvelope(bytes,key);
  const stream = new ReadableStream({start(controller) { controller.enqueue(encrypted); controller.close(); }});
  assert.deepEqual(Buffer.from(await new Response(plaintext(stream,key,length)).arrayBuffer()),bytes);
 }
});

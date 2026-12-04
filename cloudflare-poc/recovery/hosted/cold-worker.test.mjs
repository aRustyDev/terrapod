import { test } from 'node:test';
import assert from 'node:assert/strict';
import { timingSafeEqual } from 'node:crypto';
import worker from './cold-worker.mjs';

if (!crypto.subtle.timingSafeEqual) crypto.subtle.timingSafeEqual = timingSafeEqual;
const env = {TOKEN:'a'.repeat(64), FIXTURE_WORKSPACE:'ws-00000000-0000-4000-8000-000000000052', FIXTURE_NAME:'recovery-123456abcdef'};
const req = (body, token=env.TOKEN) => new Request('https://fixture/cold',{method:'POST',headers:{authorization:`Bearer ${token}`},body:JSON.stringify(body)});
test('cold worker rejects unauthenticated and arbitrary commands before accessing bindings',async () => {
 assert.equal((await worker.fetch(req({verb:'setup'},'wrong'),env)).status,403);
 assert.equal((await worker.fetch(req({verb:'query',sql:'DELETE FROM workspaces'}),env)).status,400);
 assert.equal((await worker.fetch(req({verb:'setup',sql:'DELETE FROM workspaces'}),env)).status,400);
 assert.equal((await worker.fetch(req({verb:'probe',side:'other'}),env)).status,400);
});

import { DatabaseSync } from 'node:sqlite';
import { readdir, readFile, mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { encryptEnvelope, importBundle, SOURCE_COMMIT } from '../import.mjs';
function adapter(db) { return {prepare(sql) { return {bind(...args) { return {first:async()=>db.prepare(sql).get(...args) ?? null, all:async()=>({results:db.prepare(sql).all(...args)}),run:async()=>db.prepare(sql).run(...args)}; },first:async()=>db.prepare(sql).get() ?? null,all:async()=>({results:db.prepare(sql).all()}),run:async()=>db.prepare(sql).run()};}, async batch(statements) {db.exec('BEGIN');try {for(const s of statements) await s.run();db.exec('COMMIT');} catch(e) {db.exec('ROLLBACK');throw e;}}}; }
function bucket() { const map = new Map(); return {put:async(k,v)=>map.set(k,Buffer.from(v)),get:async k=>map.has(k)?{arrayBuffer:async()=>map.get(k)}:null}; }
test('cold fixture promotes an independently imported encrypted state',async()=>{
 const src=new DatabaseSync(':memory:'), dst=new DatabaseSync(':memory:'), authority=new DatabaseSync(':memory:');
 const dir=await mkdtemp(join(tmpdir(),'cold-worker-'));
 try {
  const migrations=new URL('../../migrations/',import.meta.url); for(const file of (await readdir(migrations)).filter(x=>x.endsWith('.sql')).sort()) {const sql=await readFile(new URL(file,migrations),'utf8');src.exec(sql);dst.exec(sql);}
  const key=randomBytes(32).toString('base64url'), broker={fetch:async()=>Response.json({key,wrapped:'wrapped'})}, target=bucket();
  const bindings={...env,SOURCE:adapter(src),TARGET:adapter(dst),AUTHORITY:adapter(authority),TARGET_STATE:target,BROKER:broker};
  const call=async body=>worker.fetch(req(body),bindings);
  assert.equal((await call({verb:'setup'})).status,200);
  const id='sv-00000000-0000-4000-8000-000000000052', transfer='upl-00000000-0000-4000-8000-000000000052';
  const bytes=Buffer.from('{"serial":1,"lineage":"test"}'), sha=createHash('sha256').update(bytes).digest('hex');
  src.prepare("INSERT INTO workspace_tokens VALUES ('hash',?,'principal')").run(env.FIXTURE_WORKSPACE);
  src.prepare("INSERT INTO state_versions(id,workspace_id,actor,fence,serial,lineage,md5,grant_expires,created_at) VALUES (?,?,'fixture',0,1,'test','x',0,1)").run(id,env.FIXTURE_WORKSPACE);
  src.prepare("INSERT INTO transfers(id,version_id,wrapped_key,expires_at) VALUES (?,?,'wrapped',0)").run(transfer,id);
  src.prepare("UPDATE state_versions SET committed_at=2,upload_id=?,object_key='source',plain_size=?,sha256=? WHERE id=?").run(transfer,bytes.length,sha,id);
  assert.equal((await call({verb:'capture'})).status,200); assert.equal((await call({verb:'close'})).status,200);
  await mkdir(dir+'/objects'); await writeFile(dir+'/objects/'+sha,bytes);
  const w=src.prepare('SELECT * FROM workspaces').get();
  await writeFile(dir+'/manifest.json',JSON.stringify({schemaVersion:1,sourceCommit:SOURCE_COMMIT,checkpoint:{sequence:1,committedAt:2},workspaces:[{id:w.id,name:w.name,currentVersionId:id,lockOwner:null,fence:0,stateDiverged:false,createdAt:w.created_at,states:[{id,serial:1,lineage:'test',sha256:sha,createdAt:1,committedAt:2,deletedAt:null}],configurations:[]}]}));
  await importBundle({bundleDir:dir,db:bindings.TARGET,state:target,artifacts:bucket(),broker});
  dst.prepare("UPDATE workspaces SET name='wrong-fixture'").run();
  assert.equal((await call({verb:'promote'})).status,409);
  assert.equal(dst.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='recovery_gate'").get().n,0);
  dst.prepare('UPDATE workspaces SET name=?').run(env.FIXTURE_NAME);
  const batch=bindings.TARGET.batch;
  let failBatch=true;
  bindings.TARGET.batch=async statements=>{if (failBatch) {failBatch=false; return batch([...statements,bindings.TARGET.prepare('INSERT INTO missing_table VALUES (1)')]);} return batch(statements);};
  assert.equal((await call({verb:'promote'})).status,409);
  assert.equal(dst.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='recovery_gate'").get().n,0);
  assert.equal(dst.prepare('SELECT count(*) AS n FROM workspace_tokens').get().n,0);
  // Simulate a committed preparation whose response is lost.
  bindings.TARGET.batch=async statements=>{await batch(statements); throw Error('lost D1 response');};
  let failVerification=true;
  const get=target.get; target.get=async key=>{assert.equal(dst.prepare('SELECT writable FROM recovery_gate WHERE id=1').get().writable,0); if (failVerification) {failVerification=false; throw Error('temporary object outage');} return get(key);};
  assert.equal((await call({verb:'promote'})).status,409);
  assert.equal(dst.prepare('SELECT writable FROM recovery_gate WHERE id=1').get().writable,0);
  assert.equal(authority.prepare('SELECT epoch FROM recovery_writer').get().epoch,1);
  dst.exec('DROP TRIGGER recovery_fence_workspace_tokens_update');
  dst.prepare("UPDATE workspace_tokens SET principal='different'").run();
  dst.exec("CREATE TRIGGER recovery_fence_workspace_tokens_update BEFORE UPDATE ON workspace_tokens WHEN NOT EXISTS (SELECT 1 FROM recovery_gate WHERE id=1 AND writable=1) BEGIN SELECT RAISE(ABORT,'Recovery writer is fenced'); END");
  assert.equal((await call({verb:'promote'})).status,409);
  dst.exec('DROP TRIGGER recovery_fence_workspace_tokens_update');
  dst.prepare("UPDATE workspace_tokens SET principal='principal'").run();
  dst.exec("CREATE TRIGGER recovery_fence_workspace_tokens_update BEFORE UPDATE ON workspace_tokens WHEN NOT EXISTS (SELECT 1 FROM recovery_gate WHERE id=1 AND writable=1) BEGIN SELECT RAISE(ABORT,'Recovery writer is fenced'); END");
  const prepareAuthority=bindings.AUTHORITY.prepare;
  bindings.AUTHORITY.prepare=sql=>{
   const statement=prepareAuthority(sql);
   if (!sql.startsWith('UPDATE recovery_writer SET')) return statement;
   return {bind:(...args)=>({first:async()=>{
    await statement.bind(...args).first();
    throw Error('response lost after authority committed');
   }})};
  };
  assert.equal((await call({verb:'promote'})).status,409);
  assert.equal(authority.prepare('SELECT epoch FROM recovery_writer').get().epoch,2);
  assert.equal(dst.prepare('SELECT writable FROM recovery_gate WHERE id=1').get().writable,0);
  bindings.AUTHORITY.prepare=prepareAuthority;
  const prepare=bindings.TARGET.prepare;
  let failOpen=true;
  bindings.TARGET.prepare=sql=>{
   const statement=prepare(sql);
   if (!sql.startsWith('UPDATE recovery_gate SET writable=1')) return statement;
   const bind=statement.bind;
   statement.bind=(...args)=>{const bound=bind(...args), first=bound.first; bound.first=async()=>{if (failOpen) {failOpen=false; throw Error('gate unavailable');} return first();}; return bound;};
   return statement;
  };
  assert.equal((await call({verb:'promote'})).status,409);
  assert.equal(authority.prepare('SELECT epoch FROM recovery_writer').get().epoch,2);
  assert.equal(dst.prepare('SELECT writable FROM recovery_gate WHERE id=1').get().writable,0);
  const promoted=await call({verb:'promote'}); assert.equal(promoted.status,200);
  const first=(await promoted.json()).value;
  // The caller can lose the successful response and retry without a new epoch.
  const retried=await call({verb:'promote'}); assert.equal(retried.status,200);
  assert.deepEqual((await retried.json()).value,first);
  assert.equal(first.epoch,2);
  assert.equal(dst.prepare('SELECT count(*) AS n FROM workspace_tokens').get().n,1);
  dst.prepare("INSERT INTO workspace_tokens VALUES ('new-hash',?,'new-principal')").run(env.FIXTURE_WORKSPACE);
  assert.equal((await call({verb:'promote'})).status,200);
  assert.equal((await (await call({verb:'probe'})).json()).value.sha256,sha);
 } finally {src.close();dst.close();authority.close();await rm(dir,{recursive:true,force:true});}
});

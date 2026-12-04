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
  const get=target.get; target.get=async key=>{assert.equal(dst.prepare('SELECT writable FROM recovery_gate WHERE id=1').get().writable,0); return get(key);};
  assert.equal((await call({verb:'promote'})).status,200); assert.equal((await (await call({verb:'probe'})).json()).value.sha256,sha);
 } finally {src.close();dst.close();authority.close();await rm(dir,{recursive:true,force:true});}
});

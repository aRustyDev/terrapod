import { test } from 'node:test';
import assert from 'node:assert/strict';
import { timingSafeEqual } from 'node:crypto';
import worker from './warm-worker.mjs';

if (!crypto.subtle.timingSafeEqual) crypto.subtle.timingSafeEqual = timingSafeEqual;
const env = {TOKEN:'a'.repeat(64), FIXTURE_WORKSPACE:'ws-00000000-0000-4000-8000-000000000052', FIXTURE_NAME:'recovery-123456abcdef'};
const req = (body, token=env.TOKEN) => new Request('https://fixture/warm',{method:'POST',headers:{authorization:`Bearer ${token}`},body:JSON.stringify(body)});
test('warm worker rejects unauthenticated and arbitrary commands before accessing bindings',async () => {
 assert.equal((await worker.fetch(req({verb:'setup'},'wrong'),env)).status,403);
 assert.equal((await worker.fetch(req({verb:'query',sql:'DELETE FROM workspaces'}),env)).status,400);
 assert.equal((await worker.fetch(req({verb:'setup',sql:'DELETE FROM workspaces'}),env)).status,400);
 assert.equal((await worker.fetch(req({verb:'probe',side:'other'}),env)).status,400);
});

import { DatabaseSync } from 'node:sqlite';
import { readdir, readFile } from 'node:fs/promises';
import { randomBytes, createHash } from 'node:crypto';
import { encryptEnvelope } from '../import.mjs';
function adapter(db) { return {prepare(sql) { return {bind(...args) { return {first:async()=>db.prepare(sql).get(...args) ?? null, all:async()=>({results:db.prepare(sql).all(...args)}),run:async()=>db.prepare(sql).run(...args)}; },first:async()=>db.prepare(sql).get() ?? null,all:async()=>({results:db.prepare(sql).all()}),run:async()=>db.prepare(sql).run()};}, async batch(statements) {db.exec('BEGIN');try {for(const s of statements) await s.run();db.exec('COMMIT');} catch(e) {db.exec('ROLLBACK');throw e;}}}; }
function bucket() { const map = new Map(); return {put:async(k,v)=>map.set(k,Buffer.from(v)),get:async k=>map.has(k)?{arrayBuffer:async()=>map.get(k)}:null}; }
test('fixed warm verbs replay authenticated state and promote a fenced target',async()=>{
 const src = new DatabaseSync(':memory:'), dst = new DatabaseSync(':memory:'), authority = new DatabaseSync(':memory:');
 try {
  const dir = new URL('../../migrations/',import.meta.url); for(const file of (await readdir(dir)).filter(x=>x.endsWith('.sql')).sort()) { const sql=await readFile(new URL(file,dir),'utf8');src.exec(sql);dst.exec(sql); }
  const key=randomBytes(32).toString('base64url');
  const bindings={...env,SOURCE:adapter(src),TARGET:adapter(dst),AUTHORITY:adapter(authority),SOURCE_STATE:bucket(),TARGET_STATE:bucket(),BROKER:{fetch:async()=>Response.json({key})}};
  const call=async body=>worker.fetch(req(body),bindings);
  assert.equal((await call({verb:'setup'})).status,200);
  const state='sv-00000000-0000-4000-8000-000000000052', transfer='upl-00000000-0000-4000-8000-000000000052';
  const bytes=Buffer.from('{"serial":1,"lineage":"test"}'), sha=createHash('sha256').update(bytes).digest('hex'), object=`${env.FIXTURE_WORKSPACE}/${state}/${transfer}.tps`;
  src.prepare("INSERT INTO state_versions(id,workspace_id,actor,fence,serial,lineage,md5,grant_expires,created_at) VALUES (?,?,'fixture',0,1,'test','x',0,1)").run(state,env.FIXTURE_WORKSPACE);
  src.prepare("INSERT INTO transfers(id,version_id,wrapped_key,expires_at) VALUES (?,?,'wrapped',0)").run(transfer,state);
  await bindings.SOURCE_STATE.put(object,encryptEnvelope(bytes,key));
  src.prepare('UPDATE state_versions SET committed_at=2,upload_id=?,object_key=?,plain_size=?,sha256=? WHERE id=?').run(transfer,object,bytes.length,sha,state);
  let result=await call({verb:'replay'}); assert.equal(result.status,200); assert.equal((await result.json()).value.target.sha256,sha);
  assert.equal((await call({verb:'promote'})).status,409);
  assert.equal(dst.prepare('SELECT sealed FROM recovery_follower').get().sealed,0);
  assert.equal(dst.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='recovery_gate'").get(),undefined);
  assert.equal((await call({verb:'replay'})).status,200);
  assert.equal((await call({verb:'close'})).status,200); bindings.SOURCE_STATE.get = async () => { throw Error('source storage unavailable'); }; assert.equal((await call({verb:'probe',side:'source'})).status,409);
  assert.equal((await call({verb:'replay'})).status,409);
  dst.prepare("UPDATE workspaces SET name='wrong-fixture'").run();
  assert.equal((await call({verb:'promote'})).status,409);
  assert.equal(dst.prepare('SELECT sealed FROM recovery_follower').get().sealed,0);
  assert.equal(dst.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='recovery_gate'").get(),undefined);
  dst.prepare('UPDATE workspaces SET name=?').run(env.FIXTURE_NAME);
  const getTarget = bindings.TARGET_STATE.get;
  bindings.TARGET_STATE.get = async () => { throw Error('temporary verification failure'); };
  assert.equal((await call({verb:'promote'})).status,409);
  assert.equal(dst.prepare('SELECT writable FROM recovery_gate').get().writable,0);
  assert.equal(authority.prepare('SELECT node FROM recovery_writer').get().node,'source-01');
  bindings.TARGET_STATE.get = getTarget;
  const prepareTarget = bindings.TARGET.prepare;
  bindings.TARGET.prepare = sql => sql === 'SELECT id,name,execution_mode FROM workspaces'
   ? {all:async()=>({results:[]})} : prepareTarget(sql);
  assert.equal((await call({verb:'promote'})).status,409);
  assert.equal(authority.prepare('SELECT node FROM recovery_writer').get().node,'source-01');
  bindings.TARGET.prepare = sql => {
   if (sql.startsWith('UPDATE recovery_gate SET writable=1')) throw Error('temporary gate failure');
   return prepareTarget(sql);
  };
  assert.equal((await call({verb:'promote'})).status,409);
  assert.equal(dst.prepare('SELECT writable FROM recovery_gate').get().writable,0);
  assert.equal(authority.prepare('SELECT node FROM recovery_writer').get().node,'target-01');
  bindings.TARGET.prepare = sql => {
   const statement = prepareTarget(sql);
   if (!sql.startsWith('UPDATE recovery_gate SET writable=1')) return statement;
   return {bind:(...args) => {
    const bound = statement.bind(...args);
    return {first:async()=>{ await bound.first(); throw Error('response lost after gate opened'); }};
   }};
  };
  assert.equal((await call({verb:'promote'})).status,409);
  const openedEpoch = dst.prepare('SELECT epoch FROM recovery_gate WHERE writable=1').get().epoch;
  bindings.TARGET.prepare = prepareTarget;
  result=await call({verb:'promote'}); assert.equal(result.status,200);
  const promoted=await result.json();
  assert.equal(promoted.value.epoch,openedEpoch);
  dst.prepare('UPDATE workspaces SET name=?').run('renamed after promotion');
  result=await call({verb:'promote'}); assert.equal(result.status,200); assert.deepEqual(await result.json(),promoted);
  result=await call({verb:'probe',side:'target'}); assert.equal(result.status,409);
 } finally {src.close();dst.close();authority.close();}
});

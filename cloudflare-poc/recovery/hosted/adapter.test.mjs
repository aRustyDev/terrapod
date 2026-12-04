import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto, timingSafeEqual } from 'node:crypto';
import ops from './ops-worker.mjs';
import { hostedBindings } from './adapter.mjs';
globalThis.crypto ??= webcrypto;
crypto.subtle.timingSafeEqual ??= timingSafeEqual;
const id = '12345678-1234-1234-1234-123456789abc';
function fixture() {
  const records = new Map();
  const bucket = { async put(k,v) {records.set(k,Uint8Array.from(v));}, async get(k) {const v=records.get(k); return v ? {arrayBuffer:async()=>v.slice().buffer} : null;} };
  const db = {prepare(sql) {return {bind(...args) {return {async first(){return {sql,args};},async all(){return {results:[{sql,args}]};},async run(){return {success:true};}};}};},async batch(items){return Promise.all(items.map(i=>i.run()));}};
  const env = { TOKEN:'ab'.repeat(32), DB:db, STATE:bucket, ARTIFACTS:bucket, BROKER:{async fetch(url,options){return Response.json({url,body:JSON.parse(options.body)});}} };
  const fetchImpl = (url,opts) => ops.fetch(new Request(url,opts),env);
  return {env, fetchImpl};
}
test('bridges importer database, object, and broker operations', async () => {
  const f=fixture(), a=hostedBindings({origin:'https://fixture.invalid',token:'ab'.repeat(32),fetchImpl:f.fetchImpl});
  const q=a.db.prepare('SELECT * FROM workspaces WHERE id = ?').bind('x');
  assert.deepEqual(await q.first(),{sql:'SELECT * FROM workspaces WHERE id = ?',args:['x']});
  assert.equal((await q.all()).results.length,1);
  assert.equal((await a.db.batch([a.db.prepare('INSERT INTO workspaces (id) VALUES (?)').bind('x')])).length,1);
  const key=`ws-${id}/sv-${id}/upl-${id}.tps`, data=Buffer.from('ciphertext');
  await a.state.put(key,data); assert.deepEqual(Buffer.from(await (await a.state.get(key)).arrayBuffer()),data);
  assert.equal(await a.state.get(`ws-${id}/sv-${id}/upl-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.tps`),null);
  const result=await a.broker.fetch('https://broker/wrap',{body:JSON.stringify({context:'c'})}); assert.equal((await result.json()).body.context,'c');
});
test('rejects unauthorized requests, nonfixture keys, and unsafe SQL', async () => {
  const f=fixture(), bad=hostedBindings({origin:'https://fixture.invalid',token:'wrong',fetchImpl:f.fetchImpl});
  await assert.rejects(bad.db.prepare('SELECT * FROM workspaces').bind().all(), /403/);
  const a=hostedBindings({origin:'https://fixture.invalid',token:'ab'.repeat(32),fetchImpl:f.fetchImpl});
  await assert.rejects(a.db.prepare('DELETE FROM workspaces').bind().run(), /400/);
  await assert.rejects(a.state.put('outside',Buffer.from('x')), /400/);
  assert.throws(()=>hostedBindings({origin:'http://fixture.invalid',token:'x'}),/HTTPS/);
});

test('bridge fails closed without a valid fixture credential binding', async () => {
  const response = await ops.fetch(new Request('https://fixture.invalid/ops', {
    method: 'POST', headers: { authorization: 'Bearer undefined' },
  }), {});
  assert.equal(response.status, 503);
});

test('source read gate denies all adapter operations after close and fails closed', async () => {
  const f=fixture(); f.env.SOURCE_READ_GATE='true'; let writable=1;
  const original=f.env.DB.prepare;
  f.env.DB.prepare=sql=>sql.includes('FROM recovery_gate') ? {first:async()=>({writable})} : original(sql);
  const a=hostedBindings({origin:'https://fixture.invalid',token:'ab'.repeat(32),fetchImpl:f.fetchImpl});
  assert.ok(await a.db.prepare('SELECT * FROM workspaces').bind().first());
  writable=0;
  await assert.rejects(a.db.prepare('SELECT * FROM workspaces').bind().first(),/503/);
  await assert.rejects(a.broker.fetch('https://broker/unwrap',{body:'{}'}),/503/);
  f.env.DB.prepare=()=>{throw Error('unavailable');};
  await assert.rejects(a.db.prepare('SELECT * FROM workspaces').bind().first(),/503/);
});

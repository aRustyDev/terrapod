// Dedicated cold-drill control plane: fixed verbs and fixed fixture bindings only.
import { installFence, assertFenced, closeWriter, initializeAuthority, promote } from '../fence.mjs';
import { followerInitialization } from '../warm.mjs';
import { decryptEnvelope } from '../import.mjs';
import { createHash } from 'node:crypto';
const src = 'source-01', dst = 'target-01', operation = 'hosted-cold-01';
const uuid = /^ws-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
async function workspace(db, env) {
 const rows = (await db.prepare('SELECT id,name,execution_mode,deleted_at FROM workspaces').all()).results;
 if (rows.length !== 1 || rows[0].id !== env.FIXTURE_WORKSPACE || rows[0].name !== env.FIXTURE_NAME || rows[0].execution_mode !== 'local' || rows[0].deleted_at !== null) throw Error('Wrong fixture workspace');
}
async function current(db, id) {
 return db.prepare('SELECT s.id,s.serial,s.lineage,s.sha256,s.committed_at FROM workspaces w JOIN state_versions s ON s.id=w.latest_version WHERE w.id=?').bind(id).first();
}
async function workspaceToken(db, id) {
 const {results} = await db.prepare('SELECT hash,principal FROM workspace_tokens WHERE workspace_id=? LIMIT 2').bind(id).all();
 return results.length === 1 ? results[0] : null;
}
async function verifyWitness(db, env, witness) {
 await workspace(db,env);
 const token = await workspaceToken(db,env.FIXTURE_WORKSPACE);
 if (!token || token.hash !== witness.token_hash || token.principal !== witness.principal) throw Error('Workspace token differs from captured witness');
 const state = await current(db,env.FIXTURE_WORKSPACE);
 if (!state || JSON.stringify(state) !== witness.receipt) throw Error('Workspace state differs from captured witness');
 return state;
}
async function prepareTarget(db, env, witness) {
 const prepared = async () => {
  const tables = (await db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('recovery_gate','recovery_follower','recovery_replayed')").all()).results.map(row=>row.name);
  if (!tables.length) return false;
  if (tables.length !== 3) throw Error('Incomplete target preparation');
  return true;
 };
 if (await prepared()) return;
 await workspace(db,env);
 try {
  await installFence(db,dst,false,[
   db.prepare('INSERT INTO workspace_tokens(hash,workspace_id,principal) VALUES (?,?,?)').bind(witness.token_hash,env.FIXTURE_WORKSPACE,witness.principal),
   ...followerInitialization(db,1,{sealed:true}),
  ]);
 } catch (error) {
  // A D1 response can be lost after commit, or another attempt can prepare first.
  if (!await prepared()) throw error;
 }
}
async function execute(verb,env) {
 if (verb === 'setup') {
  const sourceRows = (await env.SOURCE.prepare('SELECT id FROM workspaces').all()).results;
  const targetRows = (await env.TARGET.prepare('SELECT id FROM workspaces').all()).results;
  if (sourceRows.length || targetRows.length) throw Error('Fixture must begin empty');
  await env.SOURCE.prepare("INSERT INTO workspaces(id,name,execution_mode,created_at) VALUES (?,?,'local',unixepoch())").bind(env.FIXTURE_WORKSPACE,env.FIXTURE_NAME).run();
  await installFence(env.SOURCE,src,true); await initializeAuthority(env.AUTHORITY,src);
  await env.AUTHORITY.prepare('CREATE TABLE recovery_cold_witness (id INTEGER PRIMARY KEY CHECK(id=1), receipt TEXT NOT NULL, token_hash TEXT NOT NULL, principal TEXT NOT NULL)').run();
  return {ready:true};
 }
 if (verb === 'capture') {
  await workspace(env.SOURCE,env);
  const gate = await env.SOURCE.prepare('SELECT writable FROM recovery_gate WHERE node=?').bind(src).first();
  const state = await current(env.SOURCE,env.FIXTURE_WORKSPACE);
  const token = await workspaceToken(env.SOURCE,env.FIXTURE_WORKSPACE);
  if (!gate || gate.writable !== 1 || !state || !token) throw Error('Source not ready');
  await env.AUTHORITY.prepare('INSERT INTO recovery_cold_witness VALUES (1,?,?,?)').bind(JSON.stringify(state),token.hash,token.principal).run();
  return state;
 }
 if (verb === 'close') { await closeWriter(env.SOURCE,src); return {closed:true}; }
 if (verb === 'promote') {
  await assertFenced(env.SOURCE,src);
  const witness = await env.AUTHORITY.prepare('SELECT * FROM recovery_cold_witness WHERE id=1').first();
  if (!witness) throw Error('Missing captured witness');
  await verifyWitness(env.SOURCE,env,witness);
  await prepareTarget(env.TARGET,env,witness);
  const epoch = await promote({authority:env.AUTHORITY,source:env.SOURCE,target:env.TARGET,sourceNode:src,targetNode:dst,operation,sequence:1,verify:async()=>{
   const target = await verifyWitness(env.TARGET,env,witness);
   const state = await env.TARGET.prepare('SELECT * FROM state_versions WHERE id=?').bind(target.id).first();
   const transfer = await env.TARGET.prepare('SELECT * FROM transfers WHERE id=? AND version_id=?').bind(state.upload_id,state.id).first();
   if (!transfer) throw Error('Target transfer missing');
   const response = await env.BROKER.fetch('https://broker/unwrap',{method:'POST',body:JSON.stringify({context:transfer.id,wrapped:transfer.wrapped_key})});
   if (!response.ok) throw Error('Target broker unavailable');
   const obj = await env.TARGET_STATE.get(state.object_key); if (!obj) throw Error('Target object missing');
   const plain = decryptEnvelope(Buffer.from(await obj.arrayBuffer()),(await response.json()).key);
   if (plain.length !== state.plain_size || createHash('sha256').update(plain).digest('hex') !== state.sha256) throw Error('Target object corrupt');
  }});
  return {epoch,sequence:1};
 }
 if (verb === 'probe') { await workspace(env.TARGET,env); return current(env.TARGET,env.FIXTURE_WORKSPACE); }
 throw Error('Unknown verb');
}
export default {async fetch(request,env) {
 if (request.method !== 'POST' || new URL(request.url).pathname !== '/cold') return new Response(null,{status:404});
 if (!/^[a-f0-9]{64}$/.test(env.TOKEN ?? '') || !uuid.test(env.FIXTURE_WORKSPACE ?? '') || !/^recovery-[a-f0-9]{12}$/.test(env.FIXTURE_NAME ?? '')) return new Response(null,{status:503});
 const enc = new TextEncoder(), actual=enc.encode(request.headers.get('authorization') ?? ''), expected=enc.encode(`Bearer ${env.TOKEN}`);
 if (actual.length !== expected.length || !crypto.subtle.timingSafeEqual(actual,expected)) return new Response(null,{status:403});
 try { const raw=await request.text(); if (raw.length>64) return new Response(null,{status:413}); const body=JSON.parse(raw);
  if (!body || Object.keys(body).length!==1 || !['setup','capture','close','promote','probe'].includes(body.verb)) return new Response(null,{status:400});
  return Response.json({value:await execute(body.verb,env)});
 } catch { return new Response(null,{status:409}); }
}};

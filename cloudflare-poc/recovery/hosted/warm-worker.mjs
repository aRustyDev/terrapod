// Disposable, single-workspace drill only. No SQL or journal payloads are accepted from clients.
import { installFence, assertFenced, closeWriter, initializeAuthority, promote } from '../fence.mjs';
import { initializeFollower, followerStatus, installJournal, readJournal, replayJournal, sealFollower } from '../warm.mjs';

const sourceNode = 'source-01', targetNode = 'target-01', operation = 'hosted-warm-01';
const idPattern = /^ws-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const hash = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), x => x.toString(16).padStart(2,'0')).join('');
async function fixture(db, env) {
 const rows = (await db.prepare('SELECT id,name,execution_mode FROM workspaces').all()).results;
 if (rows.length !== 1 || rows[0].id !== env.FIXTURE_WORKSPACE || rows[0].name !== env.FIXTURE_NAME || rows[0].execution_mode !== 'local') throw Error('Unexpected fixture workspace');
}
async function decode(env, bucket, state, transfer) {
 if (!state || !transfer || transfer.version_id !== state.id || state.upload_id !== transfer.id || !/^[a-f0-9]{64}$/.test(state.sha256) || state.workspace_id !== env.FIXTURE_WORKSPACE || state.object_key !== `${state.workspace_id}/${state.id}/${transfer.id}.tps`) throw Error('Invalid state receipt');
 const response = await env.BROKER.fetch('https://broker/unwrap',{method:'POST',body:JSON.stringify({context:transfer.id,wrapped:transfer.wrapped_key})});
 if (!response.ok) throw Error('Broker unavailable');
 const {key} = await response.json();
 const rawKey = Uint8Array.from(atob(key.replaceAll('-','+').replaceAll('_','/') + '='), c => c.charCodeAt(0));
 const cryptoKey = await crypto.subtle.importKey('raw',rawKey,'AES-GCM',false,['decrypt']);
 const object = await bucket.get(state.object_key); if (!object) throw Error('Missing state object');
 const bytes = new Uint8Array(await object.arrayBuffer());
 if (bytes.length < 36 || new TextDecoder().decode(bytes.subarray(0,8)) !== 'TPSTATE1') throw Error('Invalid envelope');
 const header = bytes.slice(0,16), parts = []; let offset = 16, frame = 0, total = 0;
 while (true) {
  if (offset+4 > bytes.length) throw Error('Truncated envelope');
  const lengthBytes = bytes.slice(offset,offset+4), length = new DataView(lengthBytes.buffer).getUint32(0); offset += 4;
  if (length > 65536 || offset+length+16 > bytes.length) throw Error('Invalid envelope frame');
  const nonce = new Uint8Array(12); nonce.set(header.subarray(8),0); new DataView(nonce.buffer).setUint32(8,frame++);
  const aad = new Uint8Array(24); aad.set(header); aad.set(nonce.subarray(8),16); aad.set(lengthBytes,20);
  const plain = new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv:nonce,additionalData:aad,tagLength:128},cryptoKey,bytes.slice(offset,offset+length+16)));
  parts.push(plain); total += plain.length; offset += length+16;
  if (!length) { if (offset !== bytes.length) throw Error('Trailing envelope'); break; }
 }
 const plain = new Uint8Array(total); let pos = 0; for (const part of parts) { plain.set(part,pos); pos += part.length; }
 if (total !== state.plain_size || await hash(plain) !== state.sha256) throw Error('State digest mismatch');
 return bytes;
}
async function current(db, env, bucket) {
 const state = await db.prepare('SELECT s.* FROM workspaces w JOIN state_versions s ON s.id=w.latest_version WHERE w.id=?').bind(env.FIXTURE_WORKSPACE).first();
 if (!state) return null;
 const transfer = await db.prepare('SELECT * FROM transfers WHERE id=?').bind(state.upload_id).first();
 await decode(env,bucket,state,transfer);
 return { id:state.id, serial:state.serial, lineage:state.lineage, sha256:state.sha256, committedAt:state.committed_at };
}
async function execute(verb, env, side) {
 if (verb === 'setup') {
  for (const db of [env.SOURCE,env.TARGET]) {
   const rows = (await db.prepare('SELECT id FROM workspaces').all()).results;
   if (rows.length === 0) await db.prepare("INSERT INTO workspaces (id,name,execution_mode,created_at) VALUES (?,?,'local',unixepoch())").bind(env.FIXTURE_WORKSPACE,env.FIXTURE_NAME).run();
  }
 }
 await fixture(env.SOURCE,env);
 if (verb !== 'promote') await fixture(env.TARGET,env);
 if (verb === 'setup') {
  if (await current(env.SOURCE,env,env.SOURCE_STATE) || await current(env.TARGET,env,env.TARGET_STATE)) throw Error('Fixture must start empty');
  await installJournal(env.SOURCE); await installFence(env.SOURCE,sourceNode,true);
  await initializeAuthority(env.AUTHORITY,sourceNode); await initializeFollower(env.TARGET,0);
  await env.TARGET.prepare("CREATE TABLE recovery_checkpoint (id INTEGER PRIMARY KEY CHECK(id=1), sequence INTEGER NOT NULL, receipt TEXT NOT NULL)").run();
  return {ready:true};
 }
 if (verb === 'replay') {
  const gate = await env.SOURCE.prepare('SELECT writable FROM recovery_gate WHERE node=?').bind(sourceNode).first();
  const status = await followerStatus(env.TARGET); if (!gate || gate.writable !== 1 || !status || status.sealed) throw Error('Follower unavailable');
  let cursor = status.sequence;
  for (;;) {
   const entries = await readJournal(env.SOURCE,cursor); if (!entries.length) break;
   await replayJournal(env.TARGET,entries,async (state,transfer) => {
    const bytes = await decode(env,env.SOURCE_STATE,state,transfer);
    await env.TARGET_STATE.put(state.object_key,bytes); await decode(env,env.TARGET_STATE,state,transfer);
   });
   cursor = entries.at(-1).sequence;
  }
  const source = await current(env.SOURCE,env,env.SOURCE_STATE), target = await current(env.TARGET,env,env.TARGET_STATE);
  const latest = (await env.SOURCE.prepare('SELECT COALESCE(MAX(sequence),0) AS sequence FROM recovery_journal').first()).sequence;
  if (!source || latest !== cursor || JSON.stringify(source) !== JSON.stringify(target)) throw Error('Replay checkpoint changed');
  await env.TARGET.prepare('INSERT INTO recovery_checkpoint(id,sequence,receipt) VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET sequence=excluded.sequence,receipt=excluded.receipt').bind(cursor,JSON.stringify(source)).run();
  return {sequence:cursor,source,target};
 }
 if (verb === 'close') { await closeWriter(env.SOURCE,sourceNode); return {closed:true}; }
 if (verb === 'promote') {
  await assertFenced(env.SOURCE,sourceNode);
  const status = await followerStatus(env.TARGET), latest = (await env.SOURCE.prepare('SELECT COALESCE(MAX(sequence),0) AS sequence FROM recovery_journal').first()).sequence;
  if (!status || status.sequence !== latest || latest < 1) throw Error('Follower is behind');
  const witness = await env.TARGET.prepare('SELECT sequence,receipt FROM recovery_checkpoint WHERE id=1').first();
  if (!witness || witness.sequence !== latest) throw Error('Missing replay witness');
  const gateTable = await env.TARGET.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='recovery_gate'").first();
  if (!gateTable) await fixture(env.TARGET,env);
  if (!status.sealed) await sealFollower(env.TARGET,latest);
  if (!gateTable) await installFence(env.TARGET,targetNode,false);
  const epoch = await promote({authority:env.AUTHORITY,source:env.SOURCE,target:env.TARGET,sourceNode,targetNode,operation,sequence:latest,verify:async () => {
   await fixture(env.TARGET,env);
   const target = await current(env.TARGET,env,env.TARGET_STATE);
   if (!target || witness.receipt !== JSON.stringify(target)) throw Error('Target state mismatch');
  }});
  return {epoch,sequence:latest};
 }
 if (verb === 'probe') {
  if (side === 'source') { const gate = await env.SOURCE.prepare('SELECT writable FROM recovery_gate WHERE node=?').bind(sourceNode).first(); if (!gate || gate.writable !== 1) throw Error('Source closed'); }
  const state = await current(side === 'source' ? env.SOURCE : env.TARGET,env,side === 'source' ? env.SOURCE_STATE : env.TARGET_STATE);
  const sequence = side === 'source' ? (await env.SOURCE.prepare('SELECT COALESCE(MAX(sequence),0) AS sequence FROM recovery_journal').first()).sequence : (await followerStatus(env.TARGET)).sequence;
  return state ? {...state,sequence} : null;
 }
 throw Error('Unknown operation');
}
export default { async fetch(request,env) {
 if (request.method !== 'POST' || new URL(request.url).pathname !== '/warm') return new Response(null,{status:404});
 if (!/^[a-f0-9]{64}$/.test(env.TOKEN ?? '') || !idPattern.test(env.FIXTURE_WORKSPACE ?? '') || !/^recovery-[a-f0-9]{12}$/.test(env.FIXTURE_NAME ?? '')) return new Response(null,{status:503});
 const encoder = new TextEncoder(), actual = encoder.encode(request.headers.get('authorization') ?? ''), expected = encoder.encode(`Bearer ${env.TOKEN}`);
 if (actual.length !== expected.length || !crypto.subtle.timingSafeEqual(actual,expected)) return new Response(null,{status:403});
 try {
  const raw = await request.text(); if (raw.length > 128) return new Response(null,{status:413});
  const body = JSON.parse(raw); if (!body || !['setup','replay','close','promote','probe'].includes(body.verb) || (body.verb === 'probe' ? Object.keys(body).length !== 2 || !['source','target'].includes(body.side) : Object.keys(body).length !== 1)) return new Response(null,{status:400});
  return Response.json({value:await execute(body.verb,env,body.side)});
 } catch { return new Response(null,{status:409}); }
} };

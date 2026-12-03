import { readFile } from 'node:fs/promises';
import { createHash, createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';

export const SOURCE_COMMIT = '9f90abaad84d50556ee3bcd705eb9569439b5f35';
const digest = (b, alg = 'sha256') => createHash(alg).update(b).digest('hex');
const idPattern = prefix => new RegExp(`^${prefix}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`);
const integer = v => Number.isSafeInteger(v) && v >= 0;

async function loadBundle(dir) {
 const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));
 if (manifest.schemaVersion !== 1 || manifest.sourceCommit !== SOURCE_COMMIT || !integer(manifest.checkpoint?.sequence) || !integer(manifest.checkpoint?.committedAt) || !Array.isArray(manifest.workspaces)) throw Error('Invalid recovery manifest');
 const ids = new Set(), names = new Set(), payloads = new Map();
 const unique = id => { if (ids.has(id)) throw Error('Duplicate recovery ID'); ids.add(id); };
 for (const w of manifest.workspaces) {
  if (!idPattern('ws').test(w.id) || typeof w.name !== 'string' || !w.name || names.has(w.name) || !integer(w.fence) || !integer(w.createdAt) || ![0,1,false,true].includes(w.stateDiverged) || !(w.lockOwner === null || typeof w.lockOwner === 'string') || !Array.isArray(w.states) || !Array.isArray(w.configurations)) throw Error('Invalid workspace');
  unique(w.id); names.add(w.name); const serials = new Set();
  for (const [items,prefix] of [[w.states,'sv'],[w.configurations,'cv']]) for (const item of items) {
   if (!idPattern(prefix).test(item.id) || !/^[a-f0-9]{64}$/.test(item.sha256) || !integer(item.createdAt)) throw Error('Invalid recovery version');
   unique(item.id);
   if (prefix === 'sv') { if (!integer(item.serial) || serials.has(item.serial) || typeof item.lineage !== 'string' || !item.lineage || !integer(item.committedAt) || !(item.deletedAt === null || integer(item.deletedAt))) throw Error('Invalid state version'); serials.add(item.serial); }
   if (!payloads.has(item.sha256)) { const bytes = await readFile(join(dir,'objects',item.sha256)); if (!bytes.length || digest(bytes) !== item.sha256) throw Error('Recovery object digest mismatch'); payloads.set(item.sha256,bytes); }
   if (prefix === 'sv') { let state; try { state = JSON.parse(payloads.get(item.sha256).toString('utf8')); } catch { throw Error('Invalid state JSON'); } if (state.serial !== item.serial || state.lineage !== item.lineage) throw Error('State metadata mismatch'); }
  }
  if (w.currentVersionId !== null && !w.states.some(s => s.id === w.currentVersionId && s.deletedAt === null)) throw Error('Invalid current state');
 }
 return {manifest,payloads};
}
export function encryptEnvelope(bytes,key) {
 bytes = Buffer.from(bytes); const material = Buffer.from(key,'base64url'); if (material.length !== 32) throw Error('Invalid broker key');
 const header = Buffer.concat([Buffer.from('TPSTATE1'),randomBytes(8)]), chunks = [header]; let index = 0;
 for (let offset = 0;;offset += 65536) {
  const part = bytes.subarray(offset,Math.min(offset+65536,bytes.length)), nonce = Buffer.alloc(12), length = Buffer.alloc(4);
  header.copy(nonce,0,8,16); nonce.writeUInt32BE(index++,8); length.writeUInt32BE(part.length);
  const cipher = createCipheriv('aes-256-gcm',material,nonce); cipher.setAAD(Buffer.concat([header,nonce.subarray(8),length])); chunks.push(length,cipher.update(part),cipher.final(),cipher.getAuthTag()); if (!part.length) break;
 }
 return Buffer.concat(chunks);
}
export function decryptEnvelope(bytes,key) {
 bytes = Buffer.from(bytes); const material = Buffer.from(key,'base64url'); if (material.length !== 32 || bytes.length < 36 || bytes.subarray(0,8).toString() !== 'TPSTATE1') throw Error('Invalid envelope');
 const header = bytes.subarray(0,16), chunks = []; let offset = 16, index = 0;
 while (true) {
  if (offset+4 > bytes.length) throw Error('Truncated envelope'); const lengthBytes = bytes.subarray(offset,offset+4), length = lengthBytes.readUInt32BE(); offset += 4;
  if (length > 65536 || offset+length+16 > bytes.length) throw Error('Invalid envelope frame');
  const nonce = Buffer.alloc(12); header.copy(nonce,0,8,16); nonce.writeUInt32BE(index++,8);
  const cipher = createDecipheriv('aes-256-gcm',material,nonce); cipher.setAAD(Buffer.concat([header,nonce.subarray(8),lengthBytes])); cipher.setAuthTag(bytes.subarray(offset+length,offset+length+16)); chunks.push(cipher.update(bytes.subarray(offset,offset+length)),cipher.final()); offset += length+16;
  if (!length) { if (offset !== bytes.length) throw Error('Trailing envelope bytes'); break; }
 }
 return Buffer.concat(chunks);
}
async function keyBroker(broker,action,context,wrapped) {
 const response = await broker.fetch(`https://broker/${action}`,{method:'POST',body:JSON.stringify({context,wrapped})}); if (!response.ok) throw Error('Recovery broker failed');
 const result = await response.json(); if (!result.key || (action === 'wrap' && !result.wrapped)) throw Error('Invalid broker response'); return result;
}
const query = (db,sql,...args) => db.prepare(sql).bind(...args);
const all = async statement => (await statement.all()).results;

// The caller supplies isolated, local bindings; this module never constructs network clients.
export async function importBundle({bundleDir,db,state,artifacts,broker}) {
 const {manifest,payloads} = await loadBundle(bundleDir);
 for (const w of manifest.workspaces) {
  const existing = await query(db,'SELECT id FROM workspaces WHERE id = ? OR name = ?',w.id,w.name).first();
  if (existing) { await verifyWorkspace(w,payloads,{db,state,artifacts,broker}); continue; }
  const statements = [query(db,"INSERT INTO workspaces (id,name,lock_owner,fence,latest_version,state_diverged,created_at,execution_mode) VALUES (?,?,?,?,?,?,?,'local')",w.id,w.name,w.lockOwner,w.fence,w.currentVersionId,Number(w.stateDiverged),w.createdAt)];
  for (const [items,bucket,config] of [[w.states,state,false],[w.configurations,artifacts,true]]) for (const item of items) {
   const bytes = payloads.get(item.sha256), transfer = `upl-${randomUUID()}`, material = await keyBroker(broker,'wrap',transfer);
   const objectKey = config ? `configurations/${w.id}/${item.id}/${transfer}.tps` : `${w.id}/${item.id}/${transfer}.tps`;
   await bucket.put(objectKey,encryptEnvelope(bytes,material.key));
   if (config) {
    statements.push(query(db,"INSERT INTO configuration_versions (id,workspace_id,actor,source,status,auto_queue_runs,speculative,grant_expires,object_key,size,created_at,uploaded_at,encryption_transfer_id) VALUES (?,?,'recovery','recovery','uploaded',0,0,0,?,?,?,?,?)",item.id,w.id,objectKey,bytes.length,item.createdAt,item.createdAt,transfer));
    statements.push(query(db,'INSERT INTO configuration_transfers (id,configuration_id,staging_key,wrapped_key,expires_at,cleaned_at) VALUES (?,?,?,?,0,0)',transfer,item.id,`configuration-staging/${w.id}/${item.id}/${transfer}.tps`,material.wrapped));
   } else {
    statements.push(query(db,"INSERT INTO state_versions (id,workspace_id,actor,fence,serial,lineage,md5,grant_expires,committed_at,upload_id,object_key,plain_size,sha256,created_at,deleted_at) VALUES (?,?,'recovery',?,?,?,?,0,?,?,?,?,?,?,?)",item.id,w.id,w.fence,item.serial,item.lineage,digest(bytes,'md5'),item.committedAt,transfer,objectKey,bytes.length,item.sha256,item.createdAt,item.deletedAt));
    statements.push(query(db,'INSERT INTO transfers (id,version_id,wrapped_key,expires_at,cleaned_at) VALUES (?,?,?,0,0)',transfer,item.id,material.wrapped));
   }
  }
  await db.batch(statements); await verifyWorkspace(w,payloads,{db,state,artifacts,broker});
 }
 return {checkpoint:manifest.checkpoint,workspaces:manifest.workspaces.length};
}
async function verifyWorkspace(w,payloads,{db,state,artifacts,broker}) {
 const row = await query(db,'SELECT * FROM workspaces WHERE id = ?',w.id).first();
 if (!row || row.name !== w.name || row.execution_mode !== 'local' || row.latest_version !== w.currentVersionId || row.lock_owner !== w.lockOwner || row.fence !== w.fence || row.state_diverged !== Number(w.stateDiverged) || row.created_at !== w.createdAt) throw Error('Recovery workspace mismatch');
 for (const [items,bucket,config] of [[w.states,state,false],[w.configurations,artifacts,true]]) {
  const table = config ? 'configuration_versions' : 'state_versions', rows = await all(query(db,`SELECT * FROM ${table} WHERE workspace_id = ?`,w.id));
  if (rows.length !== items.length) throw Error('Recovery version count mismatch');
  for (const item of items) {
   const r = rows.find(x => x.id === item.id);
   if (!r || r.created_at !== item.createdAt || (config ? r.status !== 'uploaded' : r.serial !== item.serial || r.lineage !== item.lineage || r.sha256 !== item.sha256 || r.committed_at !== item.committedAt || r.deleted_at !== item.deletedAt)) throw Error('Recovery version mismatch');
   const transfer = config ? r.encryption_transfer_id : r.upload_id;
   const t = await query(db,`SELECT wrapped_key FROM ${config ? 'configuration_transfers' : 'transfers'} WHERE id = ? AND ${config ? 'configuration_id' : 'version_id'} = ?`,transfer,item.id).first();
   const object = await bucket.get(r.object_key); if (!t || !object) throw Error('Recovery content missing');
   const {key} = await keyBroker(broker,'unwrap',transfer,t.wrapped_key), plain = decryptEnvelope(Buffer.from(await object.arrayBuffer()),key);
   if (digest(plain) !== item.sha256 || !plain.equals(payloads.get(item.sha256)) || (config ? r.size : r.plain_size) !== plain.length) throw Error('Recovery content mismatch');
  }
 }
}
export async function verifyBundle({bundleDir,db,state,artifacts,broker}) {
 const {manifest,payloads} = await loadBundle(bundleDir), rows = await all(query(db,'SELECT id FROM workspaces'));
 if (rows.length !== manifest.workspaces.length) throw Error('Recovery workspace count mismatch');
 for (const w of manifest.workspaces) await verifyWorkspace(w,payloads,{db,state,artifacts,broker});
 return {checkpoint:manifest.checkpoint,workspaces:manifest.workspaces.length};
}

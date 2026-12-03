import * as openpgp from 'openpgp';
import { providerH1 } from './provider-hash';
import { HttpError, principal, downloadURL, stageBody, upstreamFetch, sealed, type RegistryEnv } from './core';
type Row = Record<string, any>;
const json = (x: unknown, status = 200) => Response.json(x, {status});
const valid = (s: string) => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(s) && !s.includes('..');
const check = (...xs: string[]) => { if (xs.some(x => !valid(x))) throw new HttpError(400, 'Invalid provider identifier'); };
const rows = async (env: RegistryEnv, sql: string, ...args: any[]): Promise<Row[]> => (await env.DB.prepare(sql).bind(...args).all<Row>()).results || [];
const one = async (env: RegistryEnv, sql: string, ...args: any[]): Promise<Row | null> => env.DB.prepare(sql).bind(...args).first<Row>();
const run = async (env: RegistryEnv, sql: string, ...args: any[]) => env.DB.prepare(sql).bind(...args).run();
const object = (type: string, id: string, attributes: unknown) => ({id, type, attributes});
type Actor = Awaited<ReturnType<typeof principal>>;
function allowed(actor:Actor, p:Row, write=false):boolean {
 if(actor.role==='admin') return true;
 const restrictions=actor.labels || {}, labels=JSON.parse(p.labels) as Record<string,string>;
 if(!Object.entries(restrictions).every(([k,v])=>labels[k]===v)) return false;
 return !write || (actor.role==='write' && (p.owner===actor.id || Object.keys(restrictions).length>0));
}
function requireAccess(actor:Actor, p:Row|null, write=false): asserts p is Row { if(!p || !allowed(actor,p,write)) throw new HttpError(404,'Provider not found'); }
const provider = (p: Row, role: string) => object('registry-providers', p.name, {name:p.name, namespace:'default', labels:JSON.parse(p.labels), 'owner-email':p.owner, 'created-at':p.created_at, permissions:{'can-update':role==='admin', 'can-destroy':role==='admin', 'can-create-version':role!=='read'}});
const versionObject = (v: Row, platforms: Row[]) => object('registry-provider-versions', `${v.name}/${v.version}`, {version:v.version, protocols:['5.0','6.0'], 'shasums-uploaded':true, 'shasums-sig-uploaded':!!v.signature, platforms:platforms.map(p=>({os:p.os,arch:p.arch,filename:p.filename})), 'created-at':v.created_at});
const requireRole = (role:string, required:'write'|'admin') => { if (role === 'read' || (required === 'admin' && role !== 'admin')) throw new HttpError(403,'Insufficient registry permission'); };
const bodyText = async (r: Request) => { const b = await r.arrayBuffer(); if (!b.byteLength || b.byteLength > 1048576) throw new HttpError(b.byteLength ? 413 : 400, 'Invalid body size'); return new TextDecoder().decode(b); };
function manifestEntries(manifest: string): Map<string,string> {
 const result = new Map<string,string>();
 for (const line of manifest.split(/\r?\n/)) { if (!line) continue; const m = /^([a-fA-F0-9]{64})\s+\*?([^\s/\\]+)$/.exec(line); if (!m || result.has(m[2])) throw new HttpError(422,'Invalid SHA256SUMS'); result.set(m[2],m[1].toLowerCase()); }
 if (!result.size) throw new HttpError(422,'Empty SHA256SUMS'); return result;
}
async function verifySignature(manifest:string, sig:Uint8Array, keys:Row[]):Promise<Row> {
 for (const row of keys) try {
  const key = await openpgp.readKey({armoredKey:row.armor});
  const text = new TextDecoder().decode(sig);
  const signature = text.includes('-----BEGIN PGP SIGNATURE-----') ? await openpgp.readSignature({armoredSignature:text}) : await openpgp.readSignature({binarySignature:sig});
  const verification = await openpgp.verify({message:await openpgp.createMessage({binary:new TextEncoder().encode(manifest)}), signature, verificationKeys:key});
  if (verification.signatures.length) { await verification.signatures[0].verified; return row; }
 } catch { /* try next registered key */ }
 throw new HttpError(422,'Signature did not verify against a registered key');
}
async function metadataGrant(request:Request, env:RegistryEnv, data:Uint8Array<ArrayBuffer>, kind:string):Promise<string> {
 const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',data));
 const hex=Array.from(digest,b=>b.toString(16).padStart(2,'0')).join('');
 const key=`providers/metadata/${kind}/${hex}`;
 // The key is content-addressed. Concurrent writes of the same bytes are safe.
 await env.ARTIFACTS.put(key,data);
 return downloadURL(request,env,key);
}
async function upstreamJSON(env:RegistryEnv, url:string):Promise<any> {
 const response=await upstreamFetch(env,new URL(url));
 if (!response.ok) throw new HttpError(502,'Provider upstream request failed');
 return response.json();
}
async function acquireMirror(env:RegistryEnv, host:string, ns:string, name:string, wanted?:string):Promise<void> {
 if (sealed(env)) return;
 const base=`https://${host}/v1/providers/${ns}/${name}`;
 const index=await upstreamJSON(env,`${base}/versions`);
 if (!Array.isArray(index.versions)) throw new HttpError(502,'Invalid provider upstream index');
 for (const entry of index.versions) {
  if (typeof entry.version !== 'string' || !valid(entry.version) || (wanted && entry.version!==wanted)) continue;
  if (!wanted) continue; // Only publish a version after at least one verified archive exists.
  if (!Array.isArray(entry.platforms)) continue;
  for (const platform of entry.platforms) {
   const {os,arch}=platform; if(typeof os!=='string' || typeof arch!=='string' || !valid(os) || !valid(arch)) continue;
   if(await one(env,'SELECT 1 FROM registry_mirror_platforms WHERE host=? AND namespace=? AND name=? AND version=? AND os=? AND arch=?',host,ns,name,wanted,os,arch)) continue;
   const meta=await upstreamJSON(env,`${base}/${wanted}/download/${os}/${arch}`);
   if (meta.filename !== `terraform-provider-${name}_${wanted}_${os}_${arch}.zip` || !/^[a-f0-9]{64}$/.test(meta.shasum || '') || !Array.isArray(meta.signing_keys?.gpg_public_keys)) throw new HttpError(502,'Invalid provider upstream metadata');
   const get=async (address:string) => { let target:URL; try { target=new URL(address); } catch { throw new HttpError(502,'Invalid upstream URL'); } const response=await upstreamFetch(env,target); if(!response.ok) throw new HttpError(502,'Provider upstream request failed'); return response; };
   const manifest=await bodyText(new Request('https://local/',{method:'POST',body:(await get(meta.shasums_url)).body,duplex:'half'} as RequestInit));
   const sig=new Uint8Array(await (await get(meta.shasums_signature_url)).arrayBuffer()); if(!sig.length || sig.length>1048576) throw new HttpError(502,'Invalid signature size');
   const keys=meta.signing_keys.gpg_public_keys.filter((k:any)=>typeof k.ascii_armor==='string').map((k:any)=>({armor:k.ascii_armor}));
   await verifySignature(manifest,sig,keys);
   if(manifestEntries(manifest).get(meta.filename)!==meta.shasum) throw new HttpError(422,'Upstream manifest does not match metadata');
   const response=await get(meta.download_url); if(!response.body) throw new HttpError(502,'Missing upstream archive');
   const staged=await stageBody(response.body,env.STAGING,`providers/staging/${crypto.randomUUID()}`,{maxBytes:2*1024*1024*1024,expectedSha256:meta.shasum});
   const item=await env.STAGING.get(staged.key); if(!item) throw new HttpError(500,'Staged archive missing');
   const key=`mirror/${host}/${ns}/${name}/${wanted}/${os}_${arch}/${crypto.randomUUID()}`;
   try { await env.ARTIFACTS.put(key,item.body); await env.DB.batch([env.DB.prepare('INSERT OR IGNORE INTO registry_mirror_versions VALUES (?,?,?,?)').bind(host,ns,name,wanted),env.DB.prepare('INSERT OR IGNORE INTO registry_mirror_platforms VALUES (?,?,?,?,?,?,?,?)').bind(host,ns,name,wanted,os,arch,meta.shasum,key)]); } finally { await env.STAGING.delete(staged.key); }
  }
 }
}
export async function providerRoutes(request:Request, env:RegistryEnv):Promise<Response|null> {
 const url = new URL(request.url), path = url.pathname;
 const native = path.replace(/^\/api\/terrapod\/v1(?=\/)/,'/api/v1');
 const cli = path.replace(/^\/api\/v2(?=\/registry\/providers\/)/,'/api/tfe/v2');
 const mirror = path.replace(/^\/v1\/providers(?=\/)/,'/api/v1/provider-mirror');
 if (!native.startsWith('/api/v1/registry-providers') && !native.startsWith('/api/v1/gpg-keys') && !cli.startsWith('/api/tfe/v2/registry/providers/') && !mirror.startsWith('/api/v1/provider-mirror/')) return null;
 const user = await principal(request,env,'either'); const method = request.method;
 if (native === '/api/v1/gpg-keys') {
  if (method === 'GET') return json({data:(await rows(env,'SELECT * FROM registry_gpg_keys')).map(k=>object('gpg-keys',k.id,{'key-id':k.key_id,'ascii-armor':k.armor,namespace:'default'}))});
  if (method === 'POST') { requireRole(user.role,'admin'); const attrs:any = (await request.json() as any)?.data?.attributes || {}; let key; try { const armor=attrs['ascii-armor'] || attrs.ascii_armor; if(typeof armor!=='string' || !armor.includes('-----BEGIN PGP PUBLIC KEY BLOCK-----') || armor.includes('-----BEGIN PGP PRIVATE KEY BLOCK-----')) throw new Error('Public key required'); key=await openpgp.readKey({armoredKey:armor}); if(key.isPrivate()) throw new Error('Public key required'); await key.verifyPrimaryKey(); } catch { throw new HttpError(422,'Invalid public key'); } const id=crypto.randomUUID(), keyId=key.getKeyID().toHex().toUpperCase(), armor=key.toPublic().armor(); await run(env,'INSERT INTO registry_gpg_keys (id,key_id,armor) VALUES (?,?,?)',id,keyId,armor); return json({data:object('gpg-keys',id,{'key-id':keyId,'ascii-armor':armor,namespace:'default'})},201); }
 }
 let m = /^\/api\/v1\/gpg-keys\/([^/]+)$/.exec(native);
 if (m) { check(m[1]); const k=await one(env,'SELECT * FROM registry_gpg_keys WHERE id=?',m[1]); if (!k) throw new HttpError(404,'Key not found'); if(method==='GET') return json({data:object('gpg-keys',k.id,{'key-id':k.key_id,'ascii-armor':k.armor,namespace:'default'})}); if(method==='DELETE') { requireRole(user.role,'admin'); await run(env,'DELETE FROM registry_gpg_keys WHERE id=?',m[1]); return new Response(null,{status:204}); } }
 if (native === '/api/v1/registry-providers') {
  if(method==='GET') return json({data:(await rows(env,'SELECT * FROM registry_providers')).filter(p=>allowed(user,p)).map(p=>provider(p,user.role))});
  if(method==='POST') { requireRole(user.role,'write'); const attrs:any=(await request.json() as any)?.data?.attributes || {}; check(attrs.name || ''); const labels=attrs.labels || {}; if(typeof labels!=='object' || Array.isArray(labels) || Object.entries(labels).some(([k,v])=>!k || typeof v!=='string')) throw new HttpError(422,'Invalid labels'); if(Object.entries(user.labels || {}).some(([k,v])=>labels[k]!==v)) throw new HttpError(403,'Labels outside permitted scope'); await run(env,'INSERT INTO registry_providers (name,owner,labels) VALUES (?,?,?)',attrs.name,user.id,JSON.stringify(labels)); return json({data:provider((await one(env,'SELECT * FROM registry_providers WHERE name=?',attrs.name))!,user.role)},201); }
 }
 m=/^\/api\/v1\/registry-providers\/private\/default\/([^/]+)(?:\/versions(?:\/([^/]+)(?:\/(shasums|shasums\.sig|platforms)(?:\/([^/]+)\/([^/]+))?)?)?)?$/.exec(native);
 if(m) {
  const [,name,ver,action,os,arch]=m; check(...[name,ver,os,arch].filter(Boolean)); const p=await one(env,'SELECT * FROM registry_providers WHERE name=?',name); requireAccess(user,p,method==='PUT');
  if(!ver && !native.endsWith('/versions')) { if(method==='GET') return json({data:provider(p,user.role)}); if(method==='DELETE') { requireRole(user.role,'admin'); await env.DB.batch([env.DB.prepare('DELETE FROM registry_provider_platforms WHERE name=?').bind(name),env.DB.prepare('DELETE FROM registry_provider_versions WHERE name=?').bind(name),env.DB.prepare('DELETE FROM registry_providers WHERE name=?').bind(name)]); return new Response(null,{status:204}); } }
  if(!ver && method==='GET') { const vs=await rows(env,'SELECT * FROM registry_provider_versions WHERE name=?',name); return json({data:await Promise.all(vs.map(async v=>versionObject(v,await rows(env,'SELECT * FROM registry_provider_platforms WHERE name=? AND version=?',name,v.version))))}); }
  if(ver && method==='DELETE' && !action) { requireRole(user.role,'admin'); await env.DB.batch([env.DB.prepare('DELETE FROM registry_provider_platforms WHERE name=? AND version=?').bind(name,ver),env.DB.prepare('DELETE FROM registry_provider_versions WHERE name=? AND version=?').bind(name,ver)]); return new Response(null,{status:204}); }
  if(ver && action && method==='PUT') {
   requireRole(user.role,'write'); let v=await one(env,'SELECT * FROM registry_provider_versions WHERE name=? AND version=?',name,ver);
   if(action==='shasums') { const manifest=await bodyText(request); manifestEntries(manifest); if(v) throw new HttpError(409,'Version already exists'); await run(env,'INSERT INTO registry_provider_versions (name,version,manifest) VALUES (?,?,?)',name,ver,manifest); v=await one(env,'SELECT * FROM registry_provider_versions WHERE name=? AND version=?',name,ver); }
   else if(action==='shasums.sig') { if(!v) throw new HttpError(422,'Upload SHA256SUMS first'); if(v.signature) throw new HttpError(409,'Signature already uploaded'); const sig=new Uint8Array(await request.arrayBuffer()); if(!sig.length || sig.length>1048576) throw new HttpError(413,'Invalid signature size'); const key=await verifySignature(v.manifest,sig,await rows(env,'SELECT * FROM registry_gpg_keys')); const signature=Array.from(sig, b=>String.fromCharCode(b)).join(''); await run(env,'UPDATE registry_provider_versions SET signature=?, key_id=? WHERE name=? AND version=? AND signature IS NULL',signature,key.id,name,ver); v=await one(env,'SELECT * FROM registry_provider_versions WHERE name=? AND version=?',name,ver); }
   else { if(!v?.signature || !os || !arch || !await one(env,'SELECT id FROM registry_gpg_keys WHERE id=?',v.key_id)) throw new HttpError(422,'Verified signature required'); const filename=`terraform-provider-${name}_${ver}_${os}_${arch}.zip`, sha=manifestEntries(v.manifest).get(filename); if(!sha) throw new HttpError(422,'Platform missing from signed manifest'); if(await one(env,'SELECT 1 FROM registry_provider_platforms WHERE name=? AND version=? AND os=? AND arch=?',name,ver,os,arch)) throw new HttpError(409,'Platform already uploaded'); if(!request.body) throw new HttpError(400,'Missing archive'); const tmp=`providers/staging/${crypto.randomUUID()}`; const staged=await stageBody(request.body,env.STAGING,tmp,{maxBytes:2*1024*1024*1024,expectedSha256:sha}); const h1=await providerH1(env.STAGING,staged.key); const obj=await env.STAGING.get(staged.key); if(!obj) throw new HttpError(500,'Staged archive missing'); const key=`providers/${name}/${ver}/${os}_${arch}/${crypto.randomUUID()}`; try { await env.ARTIFACTS.put(key,obj.body); await run(env,'INSERT INTO registry_provider_platforms (name,version,os,arch,filename,sha256,object_key,h1_hash) VALUES (?,?,?,?,?,?,?,?)',name,ver,os,arch,filename,sha,key,h1); } finally { await env.STAGING.delete(staged.key); } return json({data:object('registry-provider-platforms',`${name}/${ver}/${os}/${arch}`,{os,arch,filename,shasum:sha,'upload-status':'uploaded'})}); }
   return json({data:versionObject(v!,await rows(env,'SELECT * FROM registry_provider_platforms WHERE name=? AND version=?',name,ver))});
  }
 }
 m=/^\/api\/tfe\/v2\/registry\/providers\/([^/]+)\/([^/]+)\/(?:versions|([^/]+)\/download\/([^/]+)\/([^/]+))$/.exec(cli);
 if(m && method==='GET') { const [,ns,name,ver,os,arch]=m; check(...[ns,name,ver,os,arch].filter(Boolean)); if(ns!=='default') throw new HttpError(404,'Provider not found'); requireAccess(user,await one(env,'SELECT * FROM registry_providers WHERE name=?',name)); if(!ver) { const vs=await rows(env,'SELECT DISTINCT v.version FROM registry_provider_versions v JOIN registry_provider_platforms p ON p.name=v.name AND p.version=v.version JOIN registry_gpg_keys k ON k.id=v.key_id WHERE v.name=?',name); return json({versions:await Promise.all(vs.map(async v=>({version:v.version,protocols:['5.0','6.0'],platforms:await rows(env,'SELECT os,arch FROM registry_provider_platforms WHERE name=? AND version=?',name,v.version)}))) }); } const v=await one(env,'SELECT v.*,k.armor,k.key_id AS pgp_id FROM registry_provider_versions v JOIN registry_gpg_keys k ON k.id=v.key_id WHERE v.name=? AND v.version=?',name,ver), p=await one(env,'SELECT * FROM registry_provider_platforms WHERE name=? AND version=? AND os=? AND arch=?',name,ver,os,arch); if(!v || !p) throw new HttpError(404,'Platform not found'); const sums=new TextEncoder().encode(v.manifest), signature=Uint8Array.from(v.signature,(c:string)=>c.charCodeAt(0)); const [sumsURL,signatureURL]=await Promise.all([metadataGrant(request,env,sums,'sums'),metadataGrant(request,env,signature,'signature')]); return json({protocols:['5.0','6.0'],os,arch,filename:p.filename,download_url:await downloadURL(request,env,p.object_key),shasum:p.sha256,shasums_url:sumsURL,shasums_signature_url:signatureURL,signing_keys:{gpg_public_keys:[{key_id:v.pgp_id,ascii_armor:v.armor}]}}); }
 m=/^\/api\/v1\/registry-providers\/private\/default\/([^/]+)\/versions\/([^/]+)\/(shasums|shasums\.sig)$/.exec(native);
 if(m && method==='GET') { check(m[1],m[2]); requireAccess(user,await one(env,'SELECT * FROM registry_providers WHERE name=?',m[1])); const v=await one(env,'SELECT v.* FROM registry_provider_versions v JOIN registry_gpg_keys k ON k.id=v.key_id WHERE v.name=? AND v.version=?',m[1],m[2]); if(!v) throw new HttpError(404,'Version not found'); return new Response(m[3]==='shasums'?v.manifest:Uint8Array.from(v.signature,(c:string)=>c.charCodeAt(0))); }
 m=/^\/api\/v1\/provider-mirror\/([^/]+)\/([^/]+)\/([^/]+)\/(index\.json|([^/]+)\.json)$/.exec(mirror);
 if(m && method==='GET') { const [,host,ns,name,,ver]=m; check(...[host,ns,name,ver].filter(Boolean)); if(host!==url.hostname || ns!=='default') {
   if(ver) await acquireMirror(env,host,ns,name,ver);
   if(!ver) { if(!sealed(env)) { const index=await upstreamJSON(env,`https://${host}/v1/providers/${ns}/${name}/versions`); if(!Array.isArray(index.versions) || index.versions.length>10000) throw new HttpError(502,'Invalid provider upstream index'); return json({versions:Object.fromEntries(index.versions.filter((v:any)=>typeof v.version==='string' && valid(v.version)).map((v:any)=>[v.version,{}]))}); } const versions=await rows(env,'SELECT version FROM registry_mirror_versions WHERE host=? AND namespace=? AND name=?',host,ns,name); return json({versions:Object.fromEntries(versions.map(v=>[v.version,{}]))}); }
   const platforms=await rows(env,'SELECT * FROM registry_mirror_platforms WHERE host=? AND namespace=? AND name=? AND version=?',host,ns,name,ver); if(!platforms.length) throw new HttpError(404,'Provider not cached'); const archives:Record<string,unknown>={}; for(const p of platforms) archives[`${p.os}_${p.arch}`]={url:await downloadURL(request,env,p.object_key),hashes:[`zh:${p.sha256}`]}; return json({archives});
  } requireAccess(user,await one(env,'SELECT * FROM registry_providers WHERE name=?',name)); if(!ver) { const vs=await rows(env,'SELECT DISTINCT v.version FROM registry_provider_versions v JOIN registry_provider_platforms p ON p.name=v.name AND p.version=v.version JOIN registry_gpg_keys k ON k.id=v.key_id WHERE v.name=?',name); return json({versions:Object.fromEntries(vs.map(v=>[v.version,{}]))}); } const platforms=await rows(env,'SELECT p.* FROM registry_provider_platforms p JOIN registry_provider_versions v ON p.name=v.name AND p.version=v.version JOIN registry_gpg_keys k ON k.id=v.key_id WHERE p.name=? AND p.version=?',name,ver); if(!platforms.length) throw new HttpError(404,'Provider not cached'); const archives:Record<string,unknown>={}; for(const p of platforms) archives[`${p.os}_${p.arch}`]={url:await downloadURL(request,env,p.object_key),hashes:[`zh:${p.sha256}`,...(p.h1_hash?[p.h1_hash]:[])]}; return json({archives}); }
 throw new HttpError(404,'Not found');
}

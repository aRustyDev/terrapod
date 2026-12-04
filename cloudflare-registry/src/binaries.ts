import * as openpgp from 'openpgp';
import { acquireBinary, listVendorVersions } from './binary-upstream';
import { HttpError, principal, downloadURL, stageBody, sealed, type RegistryEnv } from './core';
type Row = Record<string, any>;
const one = (env:RegistryEnv, sql:string, ...args:any[]) => env.DB.prepare(sql).bind(...args).first<Row>();
const all = async (env:RegistryEnv, sql:string, ...args:any[]) => (await env.DB.prepare(sql).bind(...args).all<Row>()).results || [];
const run = (env:RegistryEnv, sql:string, ...args:any[]) => env.DB.prepare(sql).bind(...args).run();
const valid = (s:string) => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(s) && !s.includes('..');
const parse = (text:string) => { const result=new Map<string,string>(); for(const line of text.split(/\r?\n/)) { if(!line) continue; const m=/^([a-fA-F0-9]{64})\s+\*?([^\s/\\]+)$/.exec(line); if(!m || result.has(m[2])) throw new HttpError(422,'Invalid checksum manifest'); result.set(m[2],m[1].toLowerCase()); } if(!result.size) throw new HttpError(422,'Empty checksum manifest'); return result; };
const bounded = async (request:Request) => { const body=new Uint8Array(await request.arrayBuffer()); if(!body.length || body.length>1024*1024) throw new HttpError(413,'Invalid body size'); return body; };
async function verify(env:RegistryEnv, manifest:string, sig:Uint8Array) {
 const text=new TextDecoder().decode(sig);
 for(const row of await all(env,'SELECT * FROM registry_gpg_keys')) try {
  const key=await openpgp.readKey({armoredKey:row.armor});
  const signature=text.includes('-----BEGIN PGP SIGNATURE-----')?await openpgp.readSignature({armoredSignature:text}):await openpgp.readSignature({binarySignature:sig});
  const result=await openpgp.verify({message:await openpgp.createMessage({binary:new TextEncoder().encode(manifest)}),signature,verificationKeys:key});
  if(result.signatures.length) { await result.signatures[0].verified; return row.id; }
 } catch { /* try the next registered trust anchor */ }
 throw new HttpError(422,'Signature did not verify against a registered key');
}
async function available(env:RegistryEnv,tool:string):Promise<string[]> {
 const cached=await all(env,'SELECT p.version FROM binary_cache_platforms p JOIN binary_cache_versions v ON p.tool=v.tool AND p.version=v.version JOIN registry_gpg_keys k ON k.id=v.key_id WHERE p.tool=? UNION SELECT version FROM binary_upstream_platforms WHERE tool=?',tool,tool);
 const online=sealed(env)?[]:await listVendorVersions(env,tool);
 return [...new Set([...cached.map(x=>x.version),...online])].sort((a,b)=>b.localeCompare(a,undefined,{numeric:true}));
}
async function resolveVersion(env:RegistryEnv,tool:string,version:string):Promise<string> {
 if(!/^\d+(?:\.\d+)?$/.test(version)) return version;
 const result=(await available(env,tool)).find(v=>v.startsWith(version+'.') && /^\d+\.\d+\.\d+$/.test(v));
 if(!result) throw new HttpError(404,'Binary version not found'); return result;
}
export async function binaryRoutes(request:Request,env:RegistryEnv):Promise<Response|null> {
 const url=new URL(request.url), path=url.pathname.replace(/^\/api\/terrapod\/v1(?=\/)/,'/api/v1');
 if(!path.startsWith('/api/v1/binary-cache') && !path.startsWith('/api/v1/admin/binary-cache')) return null;
 const user=await principal(request,env,'either'); const admin=path.startsWith('/api/v1/admin/'); if(admin && user.role!=='admin') throw new HttpError(403,'Administrator required');
 if(path==='/api/v1/binary-cache/versions' && request.method==='GET') { const tool=url.searchParams.get('tool') || 'tofu'; if(!['terraform','tofu'].includes(tool)) throw new HttpError(400,'Unsupported tool'); return Response.json({data:await available(env,tool)}); }
 if(path==='/api/v1/admin/binary-cache/warm' && request.method==='POST') { const body:any=await request.json(); const {tool,os,arch}=body; let {version}=body; if(typeof tool!=='string' || !['terraform','tofu'].includes(tool) || typeof version!=='string' || typeof os!=='string' || typeof arch!=='string') throw new HttpError(400,'Invalid warm request'); version=await resolveVersion(env,tool,version); let p=await one(env,'SELECT p.object_key FROM binary_cache_platforms p JOIN binary_cache_versions v ON v.tool=p.tool AND v.version=p.version JOIN registry_gpg_keys k ON k.id=v.key_id WHERE p.tool=? AND p.version=? AND p.os=? AND p.arch=?',tool,version,os,arch); if(!p) { await acquireBinary(env,tool,version,os,arch); p=await one(env,'SELECT object_key FROM binary_upstream_platforms WHERE tool=? AND version=? AND os=? AND arch=?',tool,version,os,arch); } if(!p) throw new HttpError(404,'Binary not cached'); return Response.json({status:'cached',download_url:await downloadURL(request,env,p.object_key)}); }
 if(path==='/api/v1/admin/binary-cache' && request.method==='GET') { const list=await all(env,'SELECT * FROM binary_cache_platforms'); return Response.json({data:list.map(p=>({id:`${p.tool}/${p.version}/${p.os}/${p.arch}`,type:'cached-binaries',attributes:{tool:p.tool,version:p.version,os:p.os,arch:p.arch,shasum:p.sha256,attestation:'signature'}}))}); }
 const m=/^\/api\/v1\/(admin\/)?binary-cache\/([^/]+)\/([^/]+)\/(sha256sums(?:\.sig)?|([^/]+)\/([^/]+))$/.exec(path);
 if(!m) throw new HttpError(404,'Not found'); const [,adminPrefix,tool,requestedVersion,action,os,arch]=m;
 if(!['terraform','tofu'].includes(tool)) throw new HttpError(400,'Unsupported tool');
 const version=adminPrefix ? requestedVersion : await resolveVersion(env,tool,requestedVersion);
 if(!['terraform','tofu'].includes(tool) || ![version,os,arch].filter(Boolean).every(valid)) throw new HttpError(400,'Invalid binary coordinates');
 let v=await one(env,'SELECT * FROM binary_cache_versions WHERE tool=? AND version=?',tool,version);
 if(adminPrefix && request.method==='PUT') {
  if(action==='sha256sums') { const manifest=new TextDecoder().decode(await bounded(request)); parse(manifest); if(v) throw new HttpError(409,'Version exists'); await run(env,'INSERT INTO binary_cache_versions (tool,version,manifest) VALUES (?,?,?)',tool,version,manifest); return Response.json({status:'manifest uploaded'}); }
  if(action==='sha256sums.sig') { if(!v) throw new HttpError(422,'Upload manifest first'); if(v.signature) throw new HttpError(409,'Signature exists'); const signature=await bounded(request), keyId=await verify(env,v.manifest,signature); await run(env,'UPDATE binary_cache_versions SET signature=?,key_id=? WHERE tool=? AND version=? AND signature IS NULL',signature,keyId,tool,version); return Response.json({status:'signature verified'}); }
  if(!v?.signature || !await one(env,'SELECT id FROM registry_gpg_keys WHERE id=?',v.key_id)) throw new HttpError(422,'Verified signature required');
  const filename=`${tool}_${version}_${os}_${arch}.zip`, digest=parse(v.manifest).get(filename); if(!digest) throw new HttpError(422,'Archive absent from signed manifest');
  if(await one(env,'SELECT 1 FROM binary_cache_platforms WHERE tool=? AND version=? AND os=? AND arch=?',tool,version,os,arch)) throw new HttpError(409,'Binary exists');
  if(!request.body) throw new HttpError(400,'Missing archive'); const staged=await stageBody(request.body,env.STAGING,`binary/staging/${crypto.randomUUID()}`,{maxBytes:2*1024*1024*1024,expectedSha256:digest}); const item=await env.STAGING.get(staged.key); if(!item) throw new HttpError(500,'Staged archive missing'); const key=`binaries/${tool}/${version}/${os}_${arch}/${crypto.randomUUID()}`;
  try { await env.ARTIFACTS.put(key,item.body); await run(env,'INSERT INTO binary_cache_platforms VALUES (?,?,?,?,?,?)',tool,version,os,arch,digest,key); } finally { await env.STAGING.delete(staged.key); } return Response.json({status:'cached',sha256:digest},{status:201});
 }
 if(!adminPrefix && request.method==='GET') {
  const seeded=await one(env,'SELECT v.* FROM binary_cache_versions v JOIN registry_gpg_keys k ON k.id=v.key_id WHERE v.tool=? AND v.version=?',tool,version);
  let upstream=await one(env,'SELECT * FROM binary_upstream_versions WHERE tool=? AND version=?',tool,version);
  if(action==='sha256sums' || action==='sha256sums.sig') { if(!seeded && !upstream) { await acquireBinary(env,tool,version); upstream=await one(env,'SELECT * FROM binary_upstream_versions WHERE tool=? AND version=?',tool,version); } const verified=seeded || upstream; if(!verified?.signature) throw new HttpError(404,'Binary not cached'); return action==='sha256sums'?new Response(verified.manifest,{headers:{'content-type':'text/plain'}}):new Response(new Uint8Array(verified.signature),{headers:{'content-type':'application/pgp-signature'}}); }
  let platform=seeded?await one(env,'SELECT * FROM binary_cache_platforms WHERE tool=? AND version=? AND os=? AND arch=?',tool,version,os,arch):null;
  if(!platform && seeded) throw new HttpError(404,'Binary not cached');
  if(!platform) platform=await one(env,'SELECT * FROM binary_upstream_platforms WHERE tool=? AND version=? AND os=? AND arch=?',tool,version,os,arch);
  if(!platform) { await acquireBinary(env,tool,version,os,arch); platform=await one(env,'SELECT * FROM binary_upstream_platforms WHERE tool=? AND version=? AND os=? AND arch=?',tool,version,os,arch); }
  if(!platform) throw new HttpError(404,'Binary not cached'); return Response.redirect(await downloadURL(request,env,platform.object_key),302);
 }
 throw new HttpError(404,'Not found');
}

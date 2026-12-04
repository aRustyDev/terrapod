import * as pgp from 'openpgp';
import { HttpError, sealed, stageBody, upstreamFetch, type RegistryEnv } from './core';
import { VENDOR_KEYS } from './binary-vendor-keys';
const one=(env:RegistryEnv,sql:string,...args:any[])=>env.DB.prepare(sql).bind(...args).first<Record<string,any>>();
const run=(env:RegistryEnv,sql:string,...args:any[])=>env.DB.prepare(sql).bind(...args).run();
const LIMIT=1024*1024;
async function get(env:RegistryEnv,address:URL):Promise<Response> {
 let target=address; for(let i=0;i<5;i++) { const response=await upstreamFetch(env,target); if([301,302,303,307,308].includes(response.status)) { const location=response.headers.get('location'); await response.body?.cancel().catch(()=>{}); if(!location) throw new HttpError(502,'Invalid upstream redirect'); target=new URL(location,target); continue; } if(!response.ok) throw new HttpError(response.status===404?404:502,'Upstream binary request failed'); return response; } throw new HttpError(502,'Too many upstream redirects');
}
async function small(response:Response, limit=LIMIT):Promise<Uint8Array> {
 if(!response.body) throw new HttpError(502,'Empty upstream response'); const reader=response.body.getReader(); const chunks:Uint8Array[]=[]; let size=0;
 try { while(true) { const {done,value}=await reader.read(); if(done) break; size+=value.length; if(size>limit) throw new HttpError(502,'Upstream metadata too large'); chunks.push(value); } } finally { await reader.cancel().catch(()=>{}); reader.releaseLock(); }
 if(!size) throw new HttpError(502,'Empty upstream response'); const out=new Uint8Array(size); let offset=0; for(const chunk of chunks) {out.set(chunk,offset);offset+=chunk.length;} return out;
}
export async function verifyVendorManifest(manifest:Uint8Array, signature:Uint8Array, publicArmor:string):Promise<string> {
 try { const key=await pgp.readKey({armoredKey:publicArmor}); const text=new TextDecoder().decode(signature); const sig=text.includes('-----BEGIN PGP SIGNATURE-----')?await pgp.readSignature({armoredSignature:text}):await pgp.readSignature({binarySignature:signature}); const result=await pgp.verify({message:await pgp.createMessage({binary:manifest}),signature:sig,verificationKeys:key}); if(!result.signatures.length) throw new Error('No signature'); await result.signatures[0].verified; return key.getFingerprint(); } catch { throw new HttpError(422,'Vendor signature verification failed'); }
}
function digestFor(manifest:string,filename:string):string { let digest=''; for(const line of manifest.split(/\r?\n/)) { if(!line) continue; const m=/^([a-fA-F0-9]{64})\s+\*?([^\s/\\]+)$/.exec(line); if(!m) throw new HttpError(422,'Invalid vendor checksum manifest'); if(m[2]===filename) { if(digest) throw new HttpError(422,'Duplicate checksum entry'); digest=m[1].toLowerCase(); } } if(!digest) throw new HttpError(422,'Archive absent from signed checksum manifest'); return digest; }
function baseURL(env:RegistryEnv,tool:string,version:string):URL { const overrides=env as RegistryEnv & {TERRAFORM_UPSTREAM?:string,TOFU_UPSTREAM?:string}; const base=tool==='terraform'?(overrides.TERRAFORM_UPSTREAM || 'https://releases.hashicorp.com/terraform'):(overrides.TOFU_UPSTREAM || 'https://github.com/opentofu/opentofu/releases/download'); let url:URL; try {url=new URL(base.replace(/\/$/,'')+'/'+(tool==='tofu'?'v':'')+version+'/');} catch {throw new HttpError(503,'Invalid binary upstream');} return url; }
export async function listVendorVersions(env:RegistryEnv,tool:string):Promise<string[]> {
 if(!['terraform','tofu'].includes(tool)) throw new HttpError(400,'Unsupported tool');
 const overrides=env as RegistryEnv & {TERRAFORM_VERSION_INDEX?:string,TOFU_VERSION_INDEX?:string};
 const url=tool==='terraform'?(overrides.TERRAFORM_VERSION_INDEX || 'https://releases.hashicorp.com/terraform/index.json'):(overrides.TOFU_VERSION_INDEX || 'https://get.opentofu.org/tofu/api.json');
 let doc:any; try { doc=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await small(await get(env,new URL(url)),4*1024*1024))); } catch(e) { if(e instanceof HttpError) throw e; throw new HttpError(502,'Invalid version index'); }
 const versions=tool==='terraform' && doc?.versions && !Array.isArray(doc.versions) ? Object.keys(doc.versions) : tool==='tofu' && Array.isArray(doc?.versions) ? doc.versions.map((v:any)=>v?.id) : null;
 if(!versions || versions.length>10000) throw new HttpError(502,'Invalid version index');
 return versions.filter((v:unknown):v is string=>typeof v==='string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v));
}
/** The trust argument is internal injection for tests; HTTP routes always pass bundled vendor keys. */
export async function acquireBinary(env:RegistryEnv,tool:string,version:string,os?:string,arch?:string,trust:Record<string,string>=VENDOR_KEYS):Promise<void> {
 if(sealed(env)) throw new HttpError(404,'Binary not cached');
 if(!['terraform','tofu'].includes(tool) || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(version) || (os && !/^(linux|darwin|windows|freebsd|openbsd|solaris)$/.test(os)) || (arch && !/^(amd64|arm64|arm|386)$/.test(arch)) || (!!os !== !!arch)) throw new HttpError(400,'Invalid binary coordinates');
 const base=baseURL(env,tool,version), sums=`${tool}_${version}_SHA256SUMS`, suffix=tool==='tofu'?'.gpgsig':'.sig';
 let record=await one(env,'SELECT * FROM binary_upstream_versions WHERE tool=? AND version=?',tool,version);
 if(!record) { const manifest=await small(await get(env,new URL(sums,base))), signature=await small(await get(env,new URL(sums+suffix,base))); const fingerprint=await verifyVendorManifest(manifest,signature,trust[tool]); const text=new TextDecoder('utf-8',{fatal:true}).decode(manifest); await run(env,'INSERT OR IGNORE INTO binary_upstream_versions VALUES (?,?,?,?,?)',tool,version,text,signature,fingerprint); record=await one(env,'SELECT * FROM binary_upstream_versions WHERE tool=? AND version=?',tool,version); }
 if(!os || !arch) return;
 if(await one(env,'SELECT 1 FROM binary_upstream_platforms WHERE tool=? AND version=? AND os=? AND arch=?',tool,version,os,arch)) return;
 const filename=`${tool}_${version}_${os}_${arch}.zip`, digest=digestFor(record!.manifest,filename), response=await get(env,new URL(filename,base));
 if(!response.body) throw new HttpError(502,'Missing upstream binary'); const staged=await stageBody(response.body,env.STAGING,`binary/upstream-staging/${crypto.randomUUID()}`,{maxBytes:2*1024*1024*1024,expectedSha256:digest}); const object=await env.STAGING.get(staged.key); if(!object) throw new HttpError(500,'Staged binary missing'); const key=`binaries/upstream/${tool}/${version}/${os}_${arch}/${crypto.randomUUID()}`;
 try { await env.ARTIFACTS.put(key,object.body); try { await run(env,'INSERT INTO binary_upstream_platforms VALUES (?,?,?,?,?,?)',tool,version,os,arch,digest,key); } catch(e) { let winner:Record<string,any>|null; try { winner=await one(env,'SELECT object_key FROM binary_upstream_platforms WHERE tool=? AND version=? AND os=? AND arch=?',tool,version,os,arch); } catch { throw e; } if(!winner) throw e; if(winner.object_key!==key) await env.ARTIFACTS.delete(key); } } finally { await env.STAGING.delete(staged.key); }
}

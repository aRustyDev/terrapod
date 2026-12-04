import { HttpError, principal, downloadURL, stageBody, sealed, upstreamFetch, type RegistryEnv } from './core';
type Row = Record<string,any>;
const one=(env:RegistryEnv,sql:string,...args:any[])=>env.DB.prepare(sql).bind(...args).first<Row>();
const all=async(env:RegistryEnv,sql:string,...args:any[])=>(await env.DB.prepare(sql).bind(...args).all<Row>()).results || [];
const run=(env:RegistryEnv,sql:string,...args:any[])=>env.DB.prepare(sql).bind(...args).run();
const segment=(s:string)=>/^[a-z0-9_]{1,100}$/.test(s);
const versionOK=(s:string)=>/^[A-Za-z0-9_+.-]{1,100}$/.test(s) && !s.includes('..');
async function fetchDocument(env:RegistryEnv, url:URL):Promise<any> { const response=await upstreamFetch(env,url); if(!response.ok) throw new HttpError(response.status===404?404:502,'Galaxy upstream request failed'); const body=await response.text(); if(body.length>1024*1024) throw new HttpError(502,'Galaxy document too large'); try { const data=JSON.parse(body); if(!data || typeof data!=='object' || Array.isArray(data)) throw 0; return data; } catch { throw new HttpError(502,'Invalid Galaxy document'); } }
async function document(env:RegistryEnv,ns:string,name:string,kind:string,upstream:URL):Promise<any> {
 const stored=await one(env,'SELECT body FROM galaxy_documents WHERE namespace=? AND name=? AND document=?',ns,name,kind);
 if(stored) return JSON.parse(stored.body);
 if(sealed(env)) throw new HttpError(404,'Galaxy document not cached');
 const value=await fetchDocument(env,upstream);
 await run(env,'INSERT OR IGNORE INTO galaxy_documents VALUES (?,?,?,?)',ns,name,kind,JSON.stringify(value)); return value;
}

const publicGalaxy = 'https://galaxy.ansible.com';
async function galaxyArtifact(env: RegistryEnv, upstream: URL, initial: URL): Promise<Response> {
 const publishedContent = 'https://ansible-galaxy-ng.s3.dualstack.us-east-1.amazonaws.com';
 const allowedOrigins = new Set([upstream.origin, ...(upstream.origin === publicGalaxy ? [publishedContent] : [])]);
 let current = initial;
 for (let hop = 0; hop <= 3; hop++) {
  if (!allowedOrigins.has(current.origin) || current.username || current.password) break;
  const response = await upstreamFetch(env, current);
  if (![301, 302, 303, 307, 308].includes(response.status)) return response;
  const location = response.headers.get('location');
  await response.body?.cancel();
  if (!location || hop === 3) break;
  try { current = new URL(location, current); } catch { break; }
 }
 throw new HttpError(502, 'Galaxy artifact redirect is unavailable');
}
export async function galaxyRoutes(request:Request,env:RegistryEnv):Promise<Response|null> {
 const url=new URL(request.url), path=url.pathname.replace(/^\/api\/terrapod\/v1(?=\/)/,'/api/v1'); const prefix='/api/v1/package-cache/galaxy'; if(!path.startsWith(prefix+'/')) return null;
 const auth=request.headers.get('authorization') || ''; let authRequest=request;
 if(/^Token\s+/i.test(auth)) { const headers=new Headers(request.headers); headers.set('authorization',auth.replace(/^Token\s+/i,'Bearer ')); authRequest=new Request(request,{headers}); }
 await principal(authRequest,env,'either'); if(request.method!=='GET') throw new HttpError(404,'Not found');
 if(path===prefix+'/') return Response.json({description:'Terrapod',available_versions:{v3:'v3/'}});
 const m=/^\/api\/v1\/package-cache\/galaxy\/v3\/collections\/([^/]+)\/([^/]+)\/(?:versions\/(?:([^/]+)\/(?:download\/([^/]+))?)?)?$/.exec(path);
 if(!m) throw new HttpError(404,'Not found'); const [,ns,name,version,filename]=m;
 if(!segment(ns)||!segment(name)||(version&&!versionOK(version))) throw new HttpError(400,'Invalid Galaxy coordinates');
 const base=`${url.origin}${prefix}`, root=((env as RegistryEnv & {GALAXY_UPSTREAM?:string}).GALAXY_UPSTREAM || publicGalaxy).replace(/\/$/,'');
 let upstream:URL;
 try {
  const collectionPath = new URL(root).origin === publicGalaxy
   ? '/api/v3/plugin/ansible/content/published/collections/index'
   : '/api/v3/collections';
  upstream = new URL(`${root}${collectionPath}/${ns}/${name}/`);
 } catch { throw new HttpError(503,'Invalid Galaxy upstream'); }
 const local=`${base}/v3/collections/${ns}/${name}/`, upstreamVersion=(v:string)=>new URL(`versions/${v}/`,upstream);
 if(!version && !path.endsWith('/versions/')) {
  const doc=await document(env,ns,name,'collection',upstream);
  let highest=doc.highest_version;
  if(sealed(env)) {
   const held=await all(env,'SELECT version,object_key FROM galaxy_archives WHERE namespace=? AND name=?',ns,name);
   const present=(await Promise.all(held.map(async x=>await env.ARTIFACTS.head(x.object_key) ? x.version as string : null))).filter(x=>x!==null);
   if(!present.length) throw new HttpError(404,'Collection not cached');
   if(!present.includes(highest?.version)) highest=null;
  }
  return Response.json({...doc,href:local,versions_url:local+'versions/',
   highest_version:typeof highest?.version==='string'?{...highest,href:local+'versions/'+highest.version+'/'}:null});
 }
 if(!version) {
  let doc=await one(env,'SELECT body FROM galaxy_documents WHERE namespace=? AND name=? AND document=?',ns,name,'versions');
  if(!doc && !sealed(env)) { let next:URL|null=new URL('versions/?limit=100',upstream); const seen=new Set<string>(), data:any[]=[]; while(next && seen.size<50) { if(seen.has(next.href) || next.origin!==upstream.origin) throw new HttpError(502,'Invalid Galaxy pagination'); seen.add(next.href); const page=await fetchDocument(env,next); if(!Array.isArray(page.data)) throw new HttpError(502,'Invalid Galaxy versions'); data.push(...page.data); if(data.length>10000) throw new HttpError(502,'Galaxy versions limit exceeded'); const n=page.links?.next; next=typeof n==='string' && n ? new URL(n,next):null; } if(next) throw new HttpError(502,'Galaxy pagination limit exceeded'); const body=JSON.stringify({data}); await run(env,'INSERT OR IGNORE INTO galaxy_documents VALUES (?,?,?,?)',ns,name,'versions',body); doc={body}; }
  if(!doc) throw new HttpError(404,'Collection versions not cached'); const listing=JSON.parse(doc.body); let entries=(listing.data || []).filter((x:any)=>x && typeof x.version==='string' && versionOK(x.version)); if(sealed(env)) { const held=new Set((await all(env,'SELECT version FROM galaxy_archives WHERE namespace=? AND name=?',ns,name)).map(x=>x.version)); entries=entries.filter((x:any)=>held.has(x.version)); } entries=entries.map((x:any)=>({...x,href:`${local}versions/${x.version}/`})); return Response.json({meta:{count:entries.length},links:{first:local+'versions/',last:local+'versions/',next:null,previous:null},data:entries});
 }
 const expected=`${ns}-${name}-${version}.tar.gz`; if(filename && filename!==expected) throw new HttpError(404,'Artifact not found');
 let archive=await one(env,'SELECT * FROM galaxy_archives WHERE namespace=? AND name=? AND version=?',ns,name,version);
 if(sealed(env) && !archive) throw new HttpError(404,'Collection artifact not cached');
 const detail=await document(env,ns,name,`version:${version}`,upstreamVersion(version));
 if(!filename) return Response.json({...detail,href:`${local}versions/${version}/`,download_url:`${local}versions/${version}/download/${expected}`});
 if(!archive) { const sha=detail.artifact?.sha256; if(typeof sha!=='string'||!/^[a-fA-F0-9]{64}$/.test(sha)||typeof detail.download_url!=='string') throw new HttpError(502,'Galaxy artifact digest missing'); let target:URL; try { target=new URL(detail.download_url,upstream); } catch { throw new HttpError(502,'Invalid Galaxy artifact URL'); } const response=await galaxyArtifact(env,upstream,target); if(!response.ok || !response.body) throw new HttpError(502,'Galaxy artifact unavailable'); const staged=await stageBody(response.body,env.STAGING,`galaxy/staging/${crypto.randomUUID()}`,{maxBytes:512*1024*1024,expectedSha256:sha.toLowerCase()}); const item=await env.STAGING.get(staged.key); if(!item) throw new HttpError(500,'Staged artifact missing'); const key=`galaxy/${ns}/${name}/${version}/${crypto.randomUUID()}`; try { await env.ARTIFACTS.put(key,item.body); await run(env,'INSERT OR IGNORE INTO galaxy_archives VALUES (?,?,?,?,?)',ns,name,version,sha.toLowerCase(),key); } finally { await env.STAGING.delete(staged.key); } archive=await one(env,'SELECT * FROM galaxy_archives WHERE namespace=? AND name=? AND version=?',ns,name,version); }
 return Response.redirect(await downloadURL(request,env,archive!.object_key),302);
}

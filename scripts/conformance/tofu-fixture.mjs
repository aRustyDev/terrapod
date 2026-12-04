import {randomUUID,createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,isAbsolute} from 'node:path';
import {spawn} from 'node:child_process';
import http from 'node:http';
import https from 'node:https';

function run(program,args) {
 return new Promise((resolve,reject)=>{const child=spawn(program,args,{stdio:'ignore'}); child.once('error',reject); child.once('close',code=>code===0?resolve():reject(new Error('certificate generation failed')));});
}
async function sha256(path) {const hash=createHash('sha256');for await (const chunk of createReadStream(path)) hash.update(chunk);return hash.digest('hex');}

// Wrap a locally running fixture; no global CA or system configuration is changed.
export async function addTofuInit(f,{binary,sha256:expectedDigest,host='localhost',dockerImage,dockerCommand='docker'}={}) {
 if (dockerImage) {
  if (!/^ghcr\.io\/opentofu\/opentofu@sha256:[a-f0-9]{64}$/.test(dockerImage) || typeof dockerCommand !== 'string' || !dockerCommand) throw new Error('invalid Docker adapter');
 } else if (!isAbsolute(binary||'') || !/^[a-f0-9]{64}$/.test(expectedDigest||'') || await sha256(binary)!==expectedDigest) throw new Error('invalid approved OpenTofu binary');
 if (!['localhost','host.docker.internal'].includes(host)) throw new Error('invalid bridge host');
 const upstream=new URL(f.origin);
 if (upstream.protocol!=='http:' || !['127.0.0.1','localhost','[::1]'].includes(upstream.hostname) || upstream.username || upstream.password || upstream.pathname!=='/' || upstream.search || upstream.hash) throw new Error('fixture must use a loopback HTTP origin');
 const dir=await mkdtemp(join(tmpdir(),'tofu-tls-')); let server;
 try {
  const key=join(dir,'key.pem'),cert=join(dir,'cert.pem');
  await run(process.env.TERRAPOD_OPENSSL_BIN ?? 'openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost,DNS:host.docker.internal,IP:127.0.0.1']);
  server=https.createServer({key:await readFile(key),cert:await readFile(cert)},(req,res)=>{
   const headers={...req.headers,host:upstream.host,'x-forwarded-proto':'https','x-forwarded-host':req.headers.host};
   const proxy=http.request({hostname:upstream.hostname,port:upstream.port,path:req.url,method:req.method,headers},up=>{res.writeHead(up.statusCode,up.headers);up.pipe(res);});
   proxy.on('error',()=>{if(!res.headersSent) res.writeHead(502);res.end();}); req.on('aborted',()=>proxy.destroy()); req.pipe(proxy);
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const hostname=`${host}:${server.address().port}`;
  const name=`conformance-${randomUUID()}`;
  const seed=await fetch(new URL('/api/tfe/v2/organizations/default/workspaces',upstream),{method:'POST',headers:{authorization:`Bearer ${f.adminToken}`,'content-type':'application/vnd.api+json',accept:'application/vnd.api+json'},body:JSON.stringify({data:{type:'workspaces',attributes:{name}}}),signal:AbortSignal.timeout(15000)});
  let body; try {body=await seed.json();} catch {}
  if (![200,201].includes(seed.status) || body?.data?.type!=='workspaces' || typeof body?.data?.id!=='string' || !body.data.id) throw new Error('workspace provisioning failed');
  let closed=false;
  return {...f,capabilities:{...f.capabilities,opentofuInit:true,opentofuManagedPlan:false},opentofu:{...(dockerImage ? {dockerImage,dockerCommand} : {binary,sha256:expectedDigest}),origin:`https://${hostname}`,hostname,workspace:name,caFile:cert},async close(){if(closed)return;closed=true;try {await new Promise(resolve=>server.close(resolve));} finally {try {await rm(dir,{recursive:true,force:true});} finally {await f.close();}}}};
 } catch(e) {if(server?.listening) await new Promise(resolve=>server.close(resolve)); await rm(dir,{recursive:true,force:true});throw e;}
}

// Docker must be installed and the exact immutable image already cached or explicitly pulled by the caller.
export async function addTofuDockerInit(f, {image, dockerCommand='docker', host='host.docker.internal'}={}) {
 return addTofuInit(f,{dockerImage:image,dockerCommand,host});
}

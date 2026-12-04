import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

test('standalone claim, lease, artifacts and fenced completion', async () => {
 const code = await build({stdin:{resolveDir:process.cwd(),sourcefile:'worker.ts',contents:`
 import {createConfigure,getConfigure,readConfigureArtifact,configureRunner,cancelConfigure,retryConfigure} from './src/configure';
 export default {async fetch(req,env) {try {const u=new URL(req.url), p=u.pathname.split('/').filter(Boolean);
 if(u.pathname==='/create') return Response.json({id:await createConfigure(env,'ws','actor',await req.json())});
 if(u.pathname==='/read') return Response.json(await getConfigure(env,'ws',u.searchParams.get('id')));
 if(u.pathname==='/artifact') return readConfigureArtifact(env,'ws',u.searchParams.get('id'),'log');
 if(u.pathname==='/retry') return Response.json({id:await retryConfigure(env,'ws',u.searchParams.get('id'),'actor','retry-1')});
 if(u.pathname==='/cancel') {await cancelConfigure(env,'ws',u.searchParams.get('id'));return new Response(null,{status:204});}
 return (await configureRunner(req,env,p)) || new Response(null,{status:404});
 } catch(e) {return new Response(e.message,{status:e.status||500});}}};`},bundle:true,format:'esm',platform:'node',write:false});
 const mf=new Miniflare(convertV4MiniflareOptions({host:'127.0.0.1',modules:[{type:'ESModule',path:'worker.mjs',contents:code.outputFiles[0].text}],compatibilityDate:'2026-11-18',compatibilityFlags:['nodejs_compat'],d1Databases:{DB:'db'},r2Buckets:{ARTIFACTS:'bucket'},bindings:{CONFIGURE_POOL_ID:'pool',CONFIGURE_POOL_TOKEN:'pool-secret'}}));
 try {
  const base=(await mf.ready).origin, db=await mf.getD1Database('DB'), bucket=await mf.getR2Bucket('ARTIFACTS');
  const schema=await readFile('migrations/0001_control.sql','utf8');
  for(const s of schema.trim().split(/\n(?=CREATE|ALTER|DROP)/)) await db.prepare(s).run();
  await db.prepare('ALTER TABLE workspaces ADD COLUMN deleted_at INTEGER').run();
  for (const file of ['0034_configure.sql', '0036_configure_start.sql']) {
    const migration = await readFile('migrations/' + file, 'utf8');
    for (const statement of migration.trim().split(/\n(?=CREATE|ALTER|DROP)/)) await db.prepare(statement).run();
  }
  await db.prepare("INSERT INTO workspaces(id,name,created_at) VALUES('ws','ws',1)").run();
  const archive='fixture', sha=createHash('sha256').update(archive).digest('hex'); await bucket.put('archive',archive);
  const spec={archiveSha256:sha,imageDigest:'sha256:'+'a'.repeat(64),configDirectory:'.',playbook:'test.yml',inventoryPaths:[],declaredInventory:{all:{}},dynamicInventory:false,inventoryScripts:false,limit:'all',hardLimit:'all'};
  const create=await fetch(base+'/create',{method:'POST',body:JSON.stringify({pool:'pool',archiveKey:'archive',spec:{...spec,derivedBaseline:{injected:true}},deadlineSeconds:300})}); assert.equal(create.status,200,await create.clone().text()); const {id}=await create.json();
  const claim=await fetch(base+'/api/v1/configure-runner/claim',{method:'POST',headers:{authorization:'Bearer pool-secret'}}); assert.equal(claim.status,200,await claim.clone().text()); const c=await claim.json();
  assert.equal(c.spec.derivedBaseline,undefined);
  const url=base+'/api/v1/configure-runner/attempts/'+c.attemptId, headers={authorization:'Bearer '+c.leaseToken,'x-terrapod-fence':String(c.fence)};
  assert.equal(await (await fetch(url+'/archive',{headers})).text(),archive);
  assert.equal((await fetch(url+'/heartbeat',{method:'POST',headers})).status,204);
  const put=(path,body)=>fetch(url+path,{method:'PUT',headers,body});
  assert.equal((await put('/targets',JSON.stringify([{name:'host',identity:'a'.repeat(64)}]))).status,204);
  assert.equal((await put('/complete',JSON.stringify({outcome:'success',exitCode:0,hosts:[]}))).status,409);
  for(const k of ['log','events','payloads']) {const r=await put('/artifacts/'+k,k); assert.equal(r.status,204,await r.text());}
  const inventorySnapshot={configDigest:'a'.repeat(64),groupsDigest:'b'.repeat(64),hosts:{host:'c'.repeat(64)}};
  const result={outcome:'success',exitCode:0,hosts:[{name:'host',ok:1,changed:0,failures:0,unreachable:0,ignored:0,rescued:0,skipped:0,sawUnreachable:false}]};
  for (const bad of [{...inventorySnapshot,groupsDigest:'invalid'}, {...inventorySnapshot,hosts:[]},
                     {...inventorySnapshot,hosts:{'not a host':'c'.repeat(64)}}, {...inventorySnapshot,hosts:{}}]) {
    assert.equal((await put('/complete',JSON.stringify({...result,inventorySnapshot:bad}))).status,422);
  }
  assert.equal((await put('/complete',JSON.stringify({...result,outcome:'failure',exitCode:2,inventorySnapshot}))).status,422);
  assert.equal((await put('/complete',JSON.stringify({...result,hosts:[],inventorySnapshot}))).status,422);
  const done=await put('/complete',JSON.stringify({...result,inventorySnapshot})); assert.equal(done.status,204,await done.text());
  const success=await (await fetch(base+'/read?id='+id)).json();
  assert.equal(success.status,'succeeded');
  assert.deepEqual(JSON.parse(success.result).inventorySnapshot,inventorySnapshot);
  assert.equal(await (await fetch(base+'/artifact?id='+id)).text(),'log');
  assert.equal((await fetch(url+'/heartbeat',{method:'POST',headers})).status,409);
  assert.equal((await db.prepare("SELECT lock_owner FROM workspaces WHERE id='ws'").first()).lock_owner,null);
  const created2=await fetch(base+'/create',{method:'POST',body:JSON.stringify({pool:'pool',archiveKey:'archive',spec,deadlineSeconds:300})}); const second=(await created2.json()).id;
  const c2=await (await fetch(base+'/api/v1/configure-runner/claim',{method:'POST',headers:{authorization:'Bearer pool-secret'}})).json();
  const url2=base+'/api/v1/configure-runner/attempts/'+c2.attemptId, headers2={authorization:'Bearer '+c2.leaseToken,'x-terrapod-fence':String(c2.fence)};
  await fetch(base+'/cancel?id='+second,{method:'POST'});
  assert.equal((await fetch(url2+'/heartbeat',{method:'POST',headers:headers2})).status,409);
  assert.equal((await db.prepare("SELECT lock_owner FROM workspaces WHERE id='ws'").first()).lock_owner,'configure:'+second);
  assert.equal((await fetch(url2+'/stopped',{method:'POST',headers:{authorization:'Bearer pool-secret'}})).status,204);
  assert.equal((await db.prepare("SELECT lock_owner FROM workspaces WHERE id='ws'").first()).lock_owner,null);
  const created3=await fetch(base+'/create',{method:'POST',body:JSON.stringify({pool:'pool',archiveKey:'archive',spec,deadlineSeconds:300})}); const third=(await created3.json()).id;
  const c3=await (await fetch(base+'/api/v1/configure-runner/claim',{method:'POST',headers:{authorization:'Bearer pool-secret'}})).json();
  const url3=base+'/api/v1/configure-runner/attempts/'+c3.attemptId, headers3={authorization:'Bearer '+c3.leaseToken,'x-terrapod-fence':String(c3.fence)};
  await db.prepare('UPDATE configure_attempts SET lease_expires=0 WHERE id=?').bind(c3.attemptId).run();
  assert.equal((await fetch(url3+'/heartbeat',{method:'POST',headers:headers3})).status,409);
  assert.equal((await db.prepare("SELECT lock_owner FROM workspaces WHERE id='ws'").first()).lock_owner,'configure:'+third);
  assert.equal((await fetch(url3+'/stopped',{method:'POST',headers:{authorization:'Bearer pool-secret'}})).status,204);
  assert.equal((await db.prepare("SELECT lock_owner FROM workspaces WHERE id='ws'").first()).lock_owner,null);

  const created4=await fetch(base+'/create',{method:'POST',body:JSON.stringify({pool:'pool',archiveKey:'archive',spec,deadlineSeconds:300})}); const fourth=(await created4.json()).id;
  const c4=await (await fetch(base+'/api/v1/configure-runner/claim',{method:'POST',headers:{authorization:'Bearer pool-secret'}})).json();
  const url4=base+'/api/v1/configure-runner/attempts/'+c4.attemptId, h4={authorization:'Bearer '+c4.leaseToken,'x-terrapod-fence':String(c4.fence)};
  const put4=(path,body)=>fetch(url4+path,{method:'PUT',headers:h4,body});
  const targets=[{name:'ok',identity:'1'.repeat(64)},{name:'bad',identity:'2'.repeat(64)},{name:'unreached',identity:'3'.repeat(64)}];
  assert.equal((await put4('/targets',JSON.stringify(targets))).status,204);
  for(const k of ['log','events','payloads']) assert.equal((await put4('/artifacts/'+k,k)).status,204);
  const host=(name,failures)=>({name,ok:1,changed:0,failures,unreachable:0,ignored:0,rescued:0,skipped:0,sawUnreachable:false});
  assert.equal((await put4('/complete',JSON.stringify({outcome:'failure',exitCode:2,hosts:[host('ok',0),host('bad',1)]}))).status,204);
  const retry=await fetch(base+'/retry?id='+fourth,{method:'POST'}); assert.equal(retry.status,200,await retry.clone().text()); const retryId=(await retry.json()).id;
  assert.equal((await (await fetch(base+'/retry?id='+fourth,{method:'POST'})).json()).id,retryId);
  const retryClaim=await (await fetch(base+'/api/v1/configure-runner/claim',{method:'POST',headers:{authorization:'Bearer pool-secret'}})).json();
  assert.equal(retryClaim.runId,retryId); assert.deepEqual(retryClaim.spec.retryTargets,targets.slice(1));
  const observed=await (await fetch(base+'/read?id='+fourth)).json(); assert.equal(JSON.parse(observed.result).hosts.length,2);
 } finally {await mf.dispose();}
});

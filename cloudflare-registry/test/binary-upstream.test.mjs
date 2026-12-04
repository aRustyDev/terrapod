import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import * as pgp from 'openpgp';
import {authorization,workerFixture} from './worker.mjs';
for(const tool of ['terraform','tofu']) test(`${tool} verifies upstream signature and digest before caching`,async t=>{
 const {privateKey,publicKey}=await pgp.generateKey({type:'ecc',curve:'curve25519',userIDs:[{name:'test vendor'}]}); const data=Buffer.from(`${tool} binary fixture`), sha=createHash('sha256').update(data).digest('hex'), manifest=`${sha}  ${tool}_1.2.3_linux_amd64.zip\n`;
 const sig=await pgp.sign({message:await pgp.createMessage({binary:new TextEncoder().encode(manifest)}),signingKeys:await pgp.readPrivateKey({armoredKey:privateKey}),detached:true,format:'binary'});
 let count=0, bad=false;
 const {mf,db}=await workerFixture({entry:'test/binary-upstream-worker.ts',bindings:{CACHE_ONLY:'false',UPSTREAMS:'https://fixture.example',TERRAFORM_UPSTREAM:'https://fixture.example/terraform',TOFU_UPSTREAM:'https://fixture.example/tofu',TERRAFORM_VERSION_INDEX:'https://fixture.example/index',TOFU_VERSION_INDEX:'https://fixture.example/index'},serviceBindings:{UPSTREAM:req=>{count++; const path=new URL(req.url).pathname; if(path==='/index') return Response.json(tool==='terraform'?{versions:{'1.2.3':{},'1.2.11':{},'1.3.0-rc1':{}}}:{versions:[{id:'1.2.3'},{id:'1.2.11'},{id:'1.3.0-rc1'}]}); if(path.endsWith('SHA256SUMS.sig') || path.endsWith('SHA256SUMS.gpgsig')) return new Response(sig); if(path.endsWith('SHA256SUMS')) return new Response(manifest); if(path.endsWith('.zip')) return new Response(bad?'wrong':data); return new Response(null,{status:404});}}});t.after(()=>mf.dispose());
 const path=`https://test/api/v1/binary-cache/${tool}/1.2.3/linux/amd64`;
 // The HTTP route must reject this valid signature from an unpinned key.
 assert.equal((await mf.dispatchFetch(path,{headers:authorization('reader'),redirect:'manual'})).status,422);
 assert.equal(await db.prepare('SELECT count(*) AS n FROM binary_upstream_versions').first('n'),0);
 const acquire=(ambiguous=false)=>mf.dispatchFetch('https://test/test/acquire',{method:'POST',body:JSON.stringify({tool,version:'1.2.3',os:'linux',arch:'amd64',key:publicKey,ambiguous})});
 bad=true; assert.equal((await acquire()).status,400); assert.equal(await db.prepare('SELECT count(*) AS n FROM binary_upstream_platforms').first('n'),0);
 bad=false; assert.equal((await acquire(true)).status,200);
 assert.deepEqual((await (await mf.dispatchFetch(`https://test/api/v1/binary-cache/versions?tool=${tool}`,{headers:authorization('reader')})).json()).data,['1.2.11','1.2.3']);
 const prior=count, response=await mf.dispatchFetch(path,{headers:authorization('reader'),redirect:'manual'}); assert.equal(response.status,302); assert.deepEqual(Buffer.from(await (await mf.dispatchFetch(response.headers.get('location'))).arrayBuffer()),data); assert.equal(count,prior);
 assert.equal(await (await mf.dispatchFetch(`https://test/api/v1/binary-cache/${tool}/1.2.3/sha256sums`,{headers:authorization('reader')})).text(),manifest);
});
test('sealed upstream cache misses do not call transport',async t=>{let calls=0; const {mf}=await workerFixture({entry:'test/binary-upstream-worker.ts',serviceBindings:{UPSTREAM:()=>{calls++;return new Response('bad');}}});t.after(()=>mf.dispose()); const r=await mf.dispatchFetch('https://test/api/v1/binary-cache/terraform/1.2.3/linux/amd64',{headers:authorization('reader')});assert.equal(r.status,404);assert.equal(calls,0);});
test('sealed upstream hit serves persisted bytes with no transport',async t=>{let calls=0; const {mf,db,artifacts}=await workerFixture({entry:'test/binary-upstream-worker.ts',serviceBindings:{UPSTREAM:()=>{calls++;return new Response('bad');}}});t.after(()=>mf.dispose());const data=Buffer.from('previously admitted'),digest=createHash('sha256').update(data).digest('hex');await artifacts.put('fixture',data);await db.prepare('INSERT INTO binary_upstream_versions VALUES (?,?,?,?,?)').bind('tofu','1.2.3',`${digest}  tofu_1.2.3_linux_amd64.zip\n`,new Uint8Array([1]),'previously-verified').run();await db.prepare('INSERT INTO binary_upstream_platforms VALUES (?,?,?,?,?,?)').bind('tofu','1.2.3','linux','amd64',digest,'fixture').run();const r=await mf.dispatchFetch('https://test/api/v1/binary-cache/tofu/1.2.3/linux/amd64',{headers:authorization('reader'),redirect:'manual'});assert.equal(r.status,302);assert.deepEqual(Buffer.from(await (await mf.dispatchFetch(r.headers.get('location'))).arrayBuffer()),data); const partial=await mf.dispatchFetch('https://test/api/v1/binary-cache/tofu/1.2/linux/amd64',{headers:authorization('reader'),redirect:'manual'}); assert.equal(partial.status,302); assert.equal(calls,0);});

test('HashiCorp Terraform 1.12.2 verifies with the re-certified pinned key',async t=>{
 const manifest=await readFile(new URL('./fixtures/terraform-1.12.2-SHA256SUMS',import.meta.url)); const sig=await readFile(new URL('./fixtures/terraform-1.12.2-SHA256SUMS.sig',import.meta.url)); let tamper=false;
 const {mf}=await workerFixture({entry:'test/binary-upstream-worker.ts',bindings:{CACHE_ONLY:'false',UPSTREAMS:'https://fixture.example',TERRAFORM_UPSTREAM:'https://fixture.example/terraform'},serviceBindings:{UPSTREAM:req=>{ const path=new URL(req.url).pathname; return new Response(path.endsWith('.sig')?sig:tamper?Buffer.concat([manifest,Buffer.from('tampered')]):manifest);}}}); t.after(()=>mf.dispose());
 const url='https://test/api/v1/binary-cache/terraform/1.12.2/sha256sums';
 const response=await mf.dispatchFetch(url,{headers:authorization('reader')}); assert.equal(response.status,200,await response.clone().text()); assert.deepEqual(Buffer.from(await response.arrayBuffer()),manifest);
 // Independent version uses the same signature over modified data and must fail.
 tamper=true; const bad=await mf.dispatchFetch('https://test/api/v1/binary-cache/terraform/1.12.3/sha256sums',{headers:authorization('reader')}); assert.equal(bad.status,422);
});

test('HashiCorp Terraform 1.14.9 verifies with the historically complete key',async t=>{
 const manifest=await readFile(new URL('./fixtures/terraform-1.14.9-SHA256SUMS',import.meta.url)); const sig=await readFile(new URL('./fixtures/terraform-1.14.9-SHA256SUMS.sig',import.meta.url));
 const {mf}=await workerFixture({entry:'test/binary-upstream-worker.ts',bindings:{CACHE_ONLY:'false',UPSTREAMS:'https://fixture.example',TERRAFORM_UPSTREAM:'https://fixture.example/terraform'},serviceBindings:{UPSTREAM:req=>new Response(new URL(req.url).pathname.endsWith('.sig')?sig:manifest)}}); t.after(()=>mf.dispose());
 const response=await mf.dispatchFetch('https://test/api/v1/binary-cache/terraform/1.14.9/sha256sums',{headers:authorization('reader')}); assert.equal(response.status,200,await response.clone().text()); assert.deepEqual(Buffer.from(await response.arrayBuffer()),manifest);
});

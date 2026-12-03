import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as pgp from 'openpgp';
import { authorization, workerFixture } from './worker.mjs';

test('signed provider publication gates platforms and serves both mirror paths', async t => {
 const { mf } = await workerFixture({entry:'test/provider-worker.ts'}); t.after(()=>mf.dispose());
 const call=(path,method='GET',body,role='admin')=>mf.dispatchFetch('https://test'+path,{method,body,headers:authorization(role)});
 const attrs=attributes=>JSON.stringify({data:{attributes}});
 const {privateKey,publicKey}=await pgp.generateKey({type:'ecc',curve:'curve25519',userIDs:[{name:'fixture'}]});
 assert.equal((await call('/api/v1/gpg-keys','POST',attrs({'ascii-armor':publicKey}),'publisher')).status,403);
 assert.equal((await call('/api/v1/gpg-keys','POST',attrs({'ascii-armor':privateKey}))).status,422);
 assert.equal((await call('/api/v1/gpg-keys','POST',attrs({'ascii-armor':publicKey}))).status,201);
 assert.equal((await call('/api/v1/registry-providers','POST',attrs({name:'example',labels:{team:'registry'}}),'publisher')).status,201);
 const base='/api/v1/registry-providers/private/default/example/versions/1.0.0';
 assert.equal((await call('/api/v1/registry-providers/private/default/example','GET',undefined,'outsider')).status,404);
 assert.equal((await call(base+'/shasums','PUT','bad','outsider')).status,404);
 assert.equal((await call('/api/tfe/v2/registry/providers/default/example/versions','GET',undefined,'outsider')).status,404);
 assert.equal((await call('/api/v1/provider-mirror/test/default/example/index.json','GET',undefined,'outsider')).status,404);
 assert.deepEqual((await (await call('/api/v1/registry-providers','GET',undefined,'outsider')).json()).data,[]);
 const data=Buffer.from('UEsDBAoAAAAAAAKWg12V+QTbDQAAAA0AAAAIABwAYmV0YS50eHRVVAkAA7T/EWu0/xFrdXgLAAEE9gEAAAQAAAAAYmV0YSBjb250ZW50ClBLAwQKAAAAAAACloNd32io3g4AAAAOAAAACQAcAGFscGhhLnR4dFVUCQADtP8Ra7T/EWt1eAsAAQT2AQAABAAAAABhbHBoYSBjb250ZW50ClBLAQIeAwoAAAAAAAKWg12V+QTbDQAAAA0AAAAIABgAAAAAAAEAAACkgQAAAABiZXRhLnR4dFVUBQADtP8Ra3V4CwABBPYBAAAEAAAAAFBLAQIeAwoAAAAAAAKWg13faKjeDgAAAA4AAAAJABgAAAAAAAEAAACkgU8AAABhbHBoYS50eHRVVAUAA7T/EWt1eAsAAQT2AQAABAAAAABQSwUGAAAAAAIAAgCdAAAAoAAAAAAA','base64'), sha=createHash('sha256').update(data).digest('hex');
 const manifest=`${sha}  terraform-provider-example_1.0.0_linux_amd64.zip\n`;
 assert.equal((await call(base+'/shasums','PUT',manifest,'publisher')).status,200);
 assert.equal((await call(base+'/platforms/linux/amd64','PUT',data,'publisher')).status,422);
 assert.equal((await call(base+'/shasums.sig','PUT','bad signature','publisher')).status,422);
 const signature=await pgp.sign({message:await pgp.createMessage({binary:new TextEncoder().encode(manifest)}),signingKeys:await pgp.readPrivateKey({armoredKey:privateKey}),detached:true});
 assert.equal((await call(base+'/shasums.sig','PUT',signature,'publisher')).status,200);
 assert.equal((await call(base+'/platforms/linux/amd64','PUT',Buffer.from('wrong'),'publisher')).status,400);
 assert.equal((await call(base+'/platforms/linux/amd64','PUT',data,'publisher')).status,200);
 assert.equal((await call(base+'/shasums','GET',undefined,'outsider')).status,404);
 assert.equal((await call('/api/tfe/v2/registry/providers/default/example/1.0.0/download/linux/amd64','GET',undefined,'outsider')).status,404);
 assert.equal((await call('/v1/providers/test/default/example/1.0.0.json','GET',undefined,'outsider')).status,404);
 const result=await call('/api/tfe/v2/registry/providers/default/example/1.0.0/download/linux/amd64','GET',undefined,'reader');
 assert.equal(result.status,200); const payload=await result.json(); assert.equal(payload.shasum,sha); assert.ok(payload.signing_keys.gpg_public_keys[0].ascii_armor);
 assert.deepEqual(Buffer.from(await (await mf.dispatchFetch(payload.download_url)).arrayBuffer()),data);
 const sums=await mf.dispatchFetch(payload.shasums_url); assert.equal(sums.status,200); assert.equal(await sums.text(),manifest);
 const sigResponse=await mf.dispatchFetch(payload.shasums_signature_url); assert.equal(sigResponse.status,200); assert.equal(await sigResponse.text(),signature);
 assert.equal((await mf.dispatchFetch('https://test'+base+'/shasums')).status,401);
 for (const prefix of ['/api/v1/provider-mirror','/v1/providers']) { const mirror=await call(prefix+'/test/default/example/1.0.0.json','GET',undefined,'reader'); assert.equal(mirror.status,200); assert.deepEqual((await mirror.json()).archives.linux_amd64.hashes,[`zh:${sha}`,'h1:aiSQ3moYoiGeSyLvCz5igJbCCU4KtDxwy9mKwuWTuaM=']); }
});

test('upstream mirror admits only signed matching archives and sealed mode uses cache', async t => {
 const {privateKey,publicKey}=await pgp.generateKey({type:'ecc',curve:'curve25519',userIDs:[{name:'upstream'}]});
 const data=Buffer.from('upstream archive'), sha=createHash('sha256').update(data).digest('hex');
 const manifest=`${sha}  terraform-provider-example_1.0.0_linux_amd64.zip\n`;
 const signature=await pgp.sign({message:await pgp.createMessage({binary:new TextEncoder().encode(manifest)}),signingKeys:await pgp.readPrivateKey({armoredKey:privateKey}),detached:true});
 let attempts=0, incorrectFilename=false;
 const {mf,db}=await workerFixture({entry:'test/provider-worker.ts',bindings:{CACHE_ONLY:'false',UPSTREAMS:'https://upstream.example'},serviceBindings:{UPSTREAM:req=>{attempts++; const path=new URL(req.url).pathname; if(path.endsWith('/versions')) return Response.json({versions:[{version:'1.0.0',platforms:[{os:'linux',arch:'amd64'}]}]}); if(path.endsWith('/download/linux/amd64')) return Response.json({filename:incorrectFilename?'different.zip':'terraform-provider-example_1.0.0_linux_amd64.zip',shasum:sha,shasums_url:'https://upstream.example/sums',shasums_signature_url:'https://upstream.example/sig',download_url:'https://upstream.example/zip',signing_keys:{gpg_public_keys:[{ascii_armor:publicKey}]}}); return new Response(path==='/sums'?manifest:path==='/sig'?signature:data);}}});
 t.after(()=>mf.dispose());
 const path='https://test/v1/providers/upstream.example/acme/example/1.0.0.json';
 const idx=await mf.dispatchFetch('https://test/v1/providers/upstream.example/acme/example/index.json',{headers:authorization('reader')}); assert.equal(idx.status,200); assert.equal(attempts,1);
 incorrectFilename=true; assert.equal((await mf.dispatchFetch(path,{headers:authorization('reader')})).status,502); incorrectFilename=false;
 const result=await mf.dispatchFetch(path,{headers:authorization('reader')}); assert.equal(result.status,200,await result.clone().text());
 const archive=(await result.json()).archives.linux_amd64; assert.deepEqual(archive.hashes,[`zh:${sha}`]); assert.deepEqual(Buffer.from(await (await mf.dispatchFetch(archive.url)).arrayBuffer()),data);
 const count=attempts; await db.prepare('SELECT 1').first();
 assert.equal((await mf.dispatchFetch(path,{headers:authorization('reader')})).status,200); assert.equal(attempts,count+1); // online refresh reads index but reuses the verified platform
});

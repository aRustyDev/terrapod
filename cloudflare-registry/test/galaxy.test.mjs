import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {authorization,credentials,workerFixture} from './worker.mjs';
test('Galaxy v3 discovery and verified artifact admission',async t=>{
 const bytes=Buffer.from('collection'),sha=createHash('sha256').update(bytes).digest('hex'); let calls=0, bad=true;
 const {mf}=await workerFixture({entry:'test/galaxy-worker.ts',bindings:{CACHE_ONLY:'false',GALAXY_UPSTREAM:'https://galaxy.example',UPSTREAMS:'https://galaxy.example'},serviceBindings:{UPSTREAM:req=>{calls++; const p=new URL(req.url).pathname; if(p.endsWith('/download')) return new Response(bad?'wrong':bytes); if(p.endsWith('/versions/1.0.0/')) return Response.json({version:'1.0.0',artifact:{sha256:sha},download_url:'https://galaxy.example/download',metadata:{dependencies:{}}}); if(p.endsWith('/versions/')) return Response.json({data:[{version:'1.0.0'}],links:{next:null}}); return Response.json({name:'example',highest_version:{version:'1.0.0'}});}}}); t.after(()=>mf.dispose());
 const base='https://test/api/v1/package-cache/galaxy/', headers={authorization:`Token ${credentials.reader}`}, get=p=>mf.dispatchFetch(base+p,{headers,redirect:'manual'});
 assert.equal((await (await get('')).json()).available_versions.v3,'v3/');
 const collection=await (await get('v3/collections/acme/example/')).json(); assert.equal(collection.href,base+'v3/collections/acme/example/');
 const versions=await (await get('v3/collections/acme/example/versions/')).json(); assert.equal(versions.data[0].href,base+'v3/collections/acme/example/versions/1.0.0/');
 const detail=await (await get('v3/collections/acme/example/versions/1.0.0/')).json(); assert.equal(detail.artifact.sha256,sha); assert.equal(detail.download_url,base+'v3/collections/acme/example/versions/1.0.0/download/acme-example-1.0.0.tar.gz');
 assert.equal((await mf.dispatchFetch(detail.download_url,{headers,redirect:'manual'})).status,400);
 bad=false; const download=await mf.dispatchFetch(detail.download_url,{headers,redirect:'manual'}); assert.equal(download.status,302); assert.deepEqual(Buffer.from(await (await mf.dispatchFetch(download.headers.get('location'))).arrayBuffer()),bytes);
 const count=calls; assert.equal((await mf.dispatchFetch(detail.download_url,{headers,redirect:'manual'})).status,302); assert.equal(calls,count);
});
test('sealed Galaxy miss never accesses upstream',async t=>{let calls=0;const {mf}=await workerFixture({entry:'test/galaxy-worker.ts',serviceBindings:{UPSTREAM:()=>{calls++;return new Response('bad');}}}); t.after(()=>mf.dispose()); const r=await mf.dispatchFetch('https://test/api/v1/package-cache/galaxy/v3/collections/acme/example/versions/1.0.0/',{headers:authorization('reader')}); assert.equal(r.status,404); assert.equal(calls,0);});

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFile } from 'node:fs/promises';
import { startTarget } from './target.mjs';
const dir=process.env.PROBE_DIR;
const calls=[];
const source=createServer((req,res)=>{
  const path=new URL(req.url,'http://localhost').pathname;
  calls.push(req.method+' '+path);
  res.setHeader('content-type','application/vnd.api+json');
  let body;
  if(path==='/api/v2/organizations/acme') body={data:{id:'acme',type:'organizations',attributes:{name:'acme','external-id':'org-aaa'}}};
  else if(path==='/api/v2/organizations/acme/workspaces') body={data:[{id:'ws-source',type:'workspaces',attributes:{name:'migrate-fixture','execution-mode':'local','terraform-version':'1.12.4','auto-apply':false}}],meta:{pagination:{'current-page':1,'total-pages':1,'total-count':1}}};
  else body={data:[],meta:{pagination:{'current-page':1,'total-pages':1,'total-count':0}}};
  res.end(JSON.stringify(body));
});
source.listen(0,'127.0.0.1'); await once(source,'listening');
const target=await startTarget({candidateDir:process.cwd()});
const env={PATH:process.env.PATH,TERRAPOD_HOSTNAME:target.origin,TERRAPOD_TOKEN:target.adminToken,TFE_ADDRESS:`http://127.0.0.1:${source.address().port}`,TFE_TOKEN:'synthetic-source-token',TFE_ORG:'acme'};
const run=promisify(execFile), state=dir+'/state.json', results=[];
async function probe(name,args) {
 let code=0, out='';
 try {const r=await run(process.env.MIGRATOR_BIN,args,{cwd:dir,env,timeout:30000});out=r.stdout+r.stderr;} catch(e) {code=e.code??null;out=(e.stdout??'')+(e.stderr??'');}
 const response=await fetch(target.origin+'/api/v1/workspaces',{headers:{authorization:'Bearer '+target.adminToken}});
 assert.equal(response.status,200,'workspace list failed after '+name);
 const body=await response.json();
 const migrated=(body.data??[]).find(x=>x.attributes?.name==='migrate-fixture');
 results.push({name,code,workspaceID:migrated?.id??null,engineVersion:migrated?.attributes?.['engine-version']??null,output:out.replaceAll(target.adminToken,'<target-token>').replaceAll(env.TFE_TOKEN,'<source-token>').replaceAll(target.origin,'<target>').replaceAll(env.TFE_ADDRESS,'<source>').replaceAll(dir,'<probe>'),workspaceListStatus:response.status,workspaceExists:(body.data??[]).some(x=>x.attributes?.name==='migrate-fixture')});
}
try {
 const existingResponse = await fetch(target.origin+'/api/v1/organizations/default/workspaces', {method:'POST', headers:{authorization:'Bearer '+target.adminToken,'content-type':'application/vnd.api+json'}, body:JSON.stringify({data:{attributes:{name:'preserve-existing','execution-mode':'local'}}})});
 assert.equal(existingResponse.status,201);
 const existingID = (await existingResponse.json()).data.id;
 const varsPath = target.origin+'/api/v1/workspaces/'+existingID+'/vars';
 const headers = {authorization:'Bearer '+target.adminToken};
 assert.equal((await fetch(varsPath)).status,401);
 assert.equal((await fetch(varsPath,{method:'POST',headers})).status,404);
 const variables = await fetch(varsPath,{headers});
 assert.equal(variables.status,200);
 assert.deepEqual((await variables.json()).data,[]);
 const base=['apply','--source','tfe','--skip-state','--state-file',state];
 await probe('preview',base); await probe('apply',[...base,'--apply']); await probe('rerun',[...base,'--apply']);
 await probe('verify',['verify','--state-file',state]); await probe('rollback-preview',['rollback','--state-file',state]); await probe('rollback',['rollback','--state-file',state,'--apply']);
 assert.deepEqual(results.map(x=>x.code), [0,0,0,0,0,0]);
 assert.deepEqual(results.map(x=>x.workspaceExists), [false,true,true,true,true,false]);
 assert(results[1].workspaceID);
 for (const result of results.slice(1,5)) { assert.equal(result.workspaceID,results[1].workspaceID); assert.equal(result.engineVersion,'1.12.4'); }
 const finalResponse = await fetch(target.origin+'/api/v1/workspaces',{headers:{authorization:'Bearer '+target.adminToken}});
 assert.equal(finalResponse.status,200);
 const finalList = await finalResponse.json();
 assert(finalList.data.some(x=>x.attributes.name==='preserve-existing'));
 const result={candidate:target.fingerprint,results,sourceCalls:calls};
 await writeFile(dir+'/results.json',JSON.stringify(result,null,2)+'\n',{mode:0o600});
 console.log(JSON.stringify(result,null,2));
} finally {await target.close();source.close();}

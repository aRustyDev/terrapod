import assert from 'node:assert/strict';
import {createHmac,generateKeyPairSync,randomBytes} from 'node:crypto';
import {readFile,readdir,mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {gunzipSync} from 'node:zlib';
import {build} from 'esbuild';
import {convertV4MiniflareOptions,Miniflare} from 'miniflare';
const admin=randomBytes(32).toString('hex');
const fixtureKey=randomBytes(32).toString('hex');
const secret='fixture-webhook-secret';
const sha='1'.repeat(40);
const movedSha='2'.repeat(40);
const runnerToken=randomBytes(32).toString('hex');
for (const provider of ['github','gitlab']) test(`fixture ${provider} workflow fences apply after source changes`,async()=>{
 const bundle=await build({entryPoints:['src/index.ts'],bundle:true,format:'esm',platform:'node',target:'es2024',write:false,external:['cloudflare:workers']});
 const movingHead = provider === 'gitlab';
 const fixtureInput = movingHead ? {
   stdin: {
     resolveDir: process.cwd(),
     contents: `
       import fixture from "./src/vcs-fixture-worker.ts";
       let head = "${sha}";
       export default { async fetch(request) {
         const url = new URL(request.url);
         const ref = url.pathname.split("/repository/commits/")[1];
         if (ref) return Response.json({id: ref === "main" ? head : ref});
         if (url.pathname.endsWith("/merge_requests")) return Response.json([]);
         const response = await fixture.fetch(request);
         if (url.pathname.endsWith("/repository/archive.tar.gz")) head = "${movedSha}";
         return response;
       } };
     `,
   },
 } : {entryPoints:['src/vcs-fixture-worker.ts']};
 const fixture = await build({...fixtureInput,bundle:true,format:'esm',platform:'node',target:'es2024',write:false});
 const worker=new Miniflare(convertV4MiniflareOptions({workers:[{
  name:'control',modules:[{type:'ESModule',path:'control.mjs',contents:bundle.outputFiles[0].text}],compatibilityDate:'2026-11-18',compatibilityFlags:['nodejs_compat'],
  d1Databases:{DB:'control'},r2Buckets:{STATE:'state',STAGING:'staging',ARTIFACTS:'artifacts',SECRET_DOCS:'secrets'},
  durableObjects:{STATE_EVENTS:{className:'StateEvents',useSQLite:true},WORKSPACE_LISTS:{className:'WorkspaceLists',useSQLite:true}},
  serviceBindings:{VCS_FIXTURE:'vcs-fixture'},bindings:{ADMIN_TOKEN:admin,GRANT_SIGNING_KEY:'a'.repeat(64),RUNNER_TOKEN:runnerToken,VCS_FIXTURE_KEY:fixtureKey},
 },{name:'vcs-fixture',modules:[{type:'ESModule',path:'vcs-fixture.mjs',contents:fixture.outputFiles[0].text}],compatibilityDate:'2026-11-18',compatibilityFlags:['nodejs_compat']}]}));
 try {
  const origin=(await worker.ready).origin,db=await worker.getD1Database('DB');
  for(const n of (await readdir('migrations')).filter(n=>/^\d{4}_.+\.sql$/.test(n)).sort()) {
   const sql=(await readFile('migrations/'+n,'utf8')).replace(/^--.*$/gm,''); for(const stmt of sql.trim().split(/\n(?=CREATE|ALTER|DROP)/)) await db.prepare(stmt.trim()).run();
  }
  const call=(path,method='GET',body,headers={})=>fetch(origin+path,{method,headers:{authorization:'Bearer '+admin,...headers},...(body===undefined?{}:{body:typeof body==='string'?body:JSON.stringify(body)})});
  const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs8',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}});
  const attributes=provider==='github'?{name:'fixture',provider,'github-app-id':1,'github-installation-id':1,'private-key':privateKey,'webhook-secret':secret,'allowed-repositories':['fixture/terraform']}:{name:'fixture',provider,token:'fixture-token','webhook-secret':secret,'allowed-repositories':['fixture/terraform']};
  const response=await call('/api/v1/vcs-connections','POST',{data:{type:'vcs-connections',attributes}});
  assert.equal(response.status,201,await response.clone().text()); const connection=(await response.json()).data.id;
  const wsResponse=await call('/api/tfe/v2/organizations/default/workspaces','POST',{data:{attributes:{name:'vcs-fixture','vcs-repo-url':`https://${provider}.com/fixture/terraform`},relationships:{'vcs-connection':{data:{type:'vcs-connections',id:connection}}}}});
  assert.equal(wsResponse.status,201,await wsResponse.clone().text()); const workspace=(await wsResponse.json()).data.id;
  const refs = await call('/api/v1/workspaces/'+workspace+'/vcs-refs');
  assert.equal(refs.status, 200);
  assert.deepEqual(await refs.json(), {
    branches: [{name:'main',sha},{name:'feature',sha}], tags: [], 'default-branch': 'main',
  });
  const payload=JSON.stringify(provider==='github'?{installation:{id:1},ref:'refs/heads/main',after:sha,repository:{full_name:'fixture/terraform'}}:{object_kind:'push',ref:'refs/heads/main',after:sha,project:{path_with_namespace:'fixture/terraform',git_http_url:'https://gitlab.com/fixture/terraform'}});
  const signature='sha256='+createHmac('sha256',secret).update(payload).digest('hex');
  const path='/api/v1/vcs-events/'+provider; const headers=provider==='github'?{'x-github-event':'push','x-hub-signature-256':signature}:{'x-gitlab-event':'Push Hook','x-gitlab-token':secret};
  const event=()=>call(path,'POST',payload,headers);
  assert.equal((await call(path,'POST',payload,provider==='github'?{'x-github-event':'push','x-hub-signature-256':'sha256='+ '0'.repeat(64)}:{'x-gitlab-event':'Push Hook','x-gitlab-token':'bad'})).status,401);
  assert.equal((await event()).status,200); assert.equal((await event()).status,200);
  const polls=await Promise.all(Array.from({length:5},()=>call('/api/v1/vcs-poll','POST'))); for(const p of polls) assert.equal(p.status,200,await p.text());
  const selectRuns = db.prepare("SELECT * FROM managed_runs WHERE workspace_id=? AND actor='vcs-poller'").bind(workspace);
  if (movingHead) {
    for (let attempt=0; attempt<5 && !(await selectRuns.first()); attempt++) {
      await event();
      await delay(100);
    }
  }
  const runs=await selectRuns.all(); assert.equal(runs.results.length,1);
  const run=runs.results[0]; assert.equal(run.plan_only,0); assert.equal(run.runner_policy,'either');
  const cv=await db.prepare('SELECT * FROM configuration_versions WHERE id=?').bind(run.configuration_version_id).first(); assert.equal(cv.status,'uploaded');
  const artifact=await (await worker.getR2Bucket('ARTIFACTS')).get(cv.object_key); assert.ok(artifact); const tar=gunzipSync(Buffer.from(await artifact.arrayBuffer())); assert.match(tar.toString(),/terraform_data/);
  const shown=await call('/api/tfe/v2/runs/'+run.id); assert.equal(shown.status,200,await shown.clone().text()); const resource=(await shown.json()).data; assert.equal(resource.id,run.id); assert.equal(resource.attributes['vcs-commit-sha'],movingHead ? movedSha : sha);
  assert.equal((await db.prepare("SELECT count(*) n FROM configuration_versions WHERE workspace_id=?").bind(workspace).first()).n,1);
  await event(); const again=await call('/api/v1/vcs-poll','POST'); assert.equal(again.status,200); assert.equal((await db.prepare("SELECT count(*) n FROM managed_runs WHERE workspace_id=? AND actor='vcs-poller'").bind(workspace).first()).n,1);
  const claim=await call('/internal/runner/claim','POST',undefined,{authorization:'Bearer '+runnerToken,'x-terrapod-run':run.id,'x-terrapod-phase':'plan'});
  assert.equal(claim.status,200,await claim.clone().text()); const lease=await claim.json();
  const downloaded=await call('/internal/runner/runs/'+run.id+'/config','GET',undefined,{authorization:'Bearer '+lease.token});
  assert.equal(downloaded.status,200); const archive=gunzipSync(Buffer.from(await downloaded.arrayBuffer())); assert.match(archive.toString(),/terraform_data/);
  if (provider==='gitlab' && process.env.TP_TOFU_BIN) {
    const dir=await mkdtemp(join(tmpdir(),'terrapod-vcs-tofu-'));
    try {
      const size=parseInt(archive.subarray(124,136).toString().replace(/\0.*$/s,'').trim(),8);
      assert.equal(archive.subarray(0,100).toString().replace(/\0.*$/s,''),'main.tf');
      await writeFile(join(dir,'main.tf'),archive.subarray(512,512+size));
      execFileSync(process.env.TP_TOFU_BIN,['init','-backend=false','-input=false','-no-color'],{cwd:dir,stdio:'pipe'});
      const output=execFileSync(process.env.TP_TOFU_BIN,['plan','-input=false','-no-color'],{cwd:dir,encoding:'utf8'});
      assert.match(output,/1 to add/);
    } finally {await rm(dir,{recursive:true,force:true});}
  }
  const plan=await call('/internal/runner/runs/'+run.id+'/plan','PUT','fixture plan',{authorization:'Bearer '+lease.token,'x-terrapod-plan-has-changes':'1'});
  assert.equal(plan.status,200,await plan.clone().text()); const {digest}=await plan.json();
  const disable=provider==='github' ? await call('/api/v1/vcs-connections/'+connection,'PATCH',{data:{attributes:{status:'disabled'}}}) :
    await call('/api/tfe/v2/workspaces/'+workspace,'PATCH',{data:{attributes:{},relationships:{'vcs-connection':{data:null}}}});
  assert.equal(disable.status,200,await disable.clone().text());
  const apply=await call('/api/v1/runs/'+run.id+'/actions/apply','POST',{'plan-digest':digest}); assert.equal(apply.status,409,await apply.text());
  assert.equal((await db.prepare('SELECT status FROM managed_runs WHERE id=?').bind(run.id).first()).status,'planned');

 } finally {await worker.dispose();}
});

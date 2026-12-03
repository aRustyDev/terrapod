import assert from 'node:assert/strict';
import {createHmac,generateKeyPairSync,randomBytes} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import {test} from 'node:test';
import {gunzipSync} from 'node:zlib';
import {build} from 'esbuild';
import {convertV4MiniflareOptions,Miniflare} from 'miniflare';
const admin=randomBytes(32).toString('hex');
const fixtureKey=randomBytes(32).toString('hex');
const secret='fixture-webhook-secret';
const sha='1'.repeat(40);
test('fixture GitHub events and overlapping polls admit one run with a usable archive',async()=>{
 const bundle=await build({entryPoints:['src/index.ts'],bundle:true,format:'esm',platform:'node',target:'es2024',write:false,external:['cloudflare:workers']});
 const fixture=await build({entryPoints:['src/vcs-fixture-worker.ts'],bundle:true,format:'esm',platform:'node',target:'es2024',write:false});
 const worker=new Miniflare(convertV4MiniflareOptions({workers:[{
  name:'control',modules:[{type:'ESModule',path:'control.mjs',contents:bundle.outputFiles[0].text}],compatibilityDate:'2026-11-18',compatibilityFlags:['nodejs_compat'],
  d1Databases:{DB:'control'},r2Buckets:{STATE:'state',STAGING:'staging',ARTIFACTS:'artifacts',SECRET_DOCS:'secrets'},
  durableObjects:{STATE_EVENTS:{className:'StateEvents',useSQLite:true},WORKSPACE_LISTS:{className:'WorkspaceLists',useSQLite:true}},
  serviceBindings:{VCS_FIXTURE:'vcs-fixture'},bindings:{ADMIN_TOKEN:admin,GRANT_SIGNING_KEY:'a'.repeat(64),VCS_FIXTURE_KEY:fixtureKey},
 },{name:'vcs-fixture',modules:[{type:'ESModule',path:'vcs-fixture.mjs',contents:fixture.outputFiles[0].text}],compatibilityDate:'2026-11-18',compatibilityFlags:['nodejs_compat']}]}));
 try {
  const origin=(await worker.ready).origin,db=await worker.getD1Database('DB');
  for(const n of (await readdir('migrations')).filter(n=>/^\d{4}_.+\.sql$/.test(n)).sort()) {
   const sql=await readFile('migrations/'+n,'utf8'); for(const stmt of sql.trim().split(/\n(?=CREATE|ALTER|DROP)/)) await db.prepare(stmt.trim()).run();
  }
  const call=(path,method='GET',body,headers={})=>fetch(origin+path,{method,headers:{authorization:'Bearer '+admin,...headers},...(body===undefined?{}:{body:typeof body==='string'?body:JSON.stringify(body)})});
  const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs8',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}});
  const response=await call('/api/v1/vcs-connections','POST',{data:{type:'vcs-connections',attributes:{name:'fixture',provider:'github','github-app-id':1,'github-installation-id':1,'private-key':privateKey,'webhook-secret':secret,'allowed-repositories':['fixture/terraform']}}});
  assert.equal(response.status,201,await response.clone().text()); const connection=(await response.json()).data.id;
  const wsResponse=await call('/api/tfe/v2/organizations/default/workspaces','POST',{data:{attributes:{name:'vcs-fixture','vcs-repo-url':'https://github.com/fixture/terraform'},relationships:{'vcs-connection':{data:{type:'vcs-connections',id:connection}}}}});
  assert.equal(wsResponse.status,201,await wsResponse.clone().text()); const workspace=(await wsResponse.json()).data.id;
  const payload=JSON.stringify({installation:{id:1},ref:'refs/heads/main',after:sha,repository:{full_name:'fixture/terraform'}});
  const signature='sha256='+createHmac('sha256',secret).update(payload).digest('hex');
  const event=()=>call('/api/v1/vcs-events/github','POST',payload,{'x-github-event':'push','x-hub-signature-256':signature});
  assert.equal((await call('/api/v1/vcs-events/github','POST',payload,{'x-github-event':'push','x-hub-signature-256':'sha256='+ '0'.repeat(64)})).status,401);
  assert.equal((await event()).status,200); assert.equal((await event()).status,200);
  const polls=await Promise.all(Array.from({length:5},()=>call('/api/v1/vcs-poll','POST'))); for(const p of polls) assert.equal(p.status,200,await p.text());
  const runs=await db.prepare("SELECT * FROM managed_runs WHERE workspace_id=? AND actor='vcs-poller'").bind(workspace).all(); assert.equal(runs.results.length,1);
  const run=runs.results[0]; assert.equal(run.plan_only,0); assert.equal(run.runner_policy,'either');
  const cv=await db.prepare('SELECT * FROM configuration_versions WHERE id=?').bind(run.configuration_version_id).first(); assert.equal(cv.status,'uploaded');
  const artifact=await (await worker.getR2Bucket('ARTIFACTS')).get(cv.object_key); assert.ok(artifact); const tar=gunzipSync(Buffer.from(await artifact.arrayBuffer())); assert.match(tar.toString(),/terraform_data/);
  const shown=await call('/api/tfe/v2/runs/'+run.id); assert.equal(shown.status,200,await shown.clone().text()); const resource=(await shown.json()).data; assert.equal(resource.id,run.id); assert.equal(resource.attributes['vcs-commit-sha'],sha);
  await event(); const again=await call('/api/v1/vcs-poll','POST'); assert.equal(again.status,200); assert.equal((await db.prepare("SELECT count(*) n FROM managed_runs WHERE workspace_id=? AND actor='vcs-poller'").bind(workspace).first()).n,1);
 } finally {await worker.dispose();}
});

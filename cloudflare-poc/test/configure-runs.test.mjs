import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
const bundle = await build({stdin:{resolveDir:'src',contents:`
  export {configureRoutes,reconcileConfigure} from './configure-runs.ts';
  export {claimListenerConfigure,configureJobName,configureListenerRun} from './configure-listener.ts';
  export {updateWorkspacePools} from './workspace-pools.ts';
`},bundle:true,platform:'node',format:'esm',write:false});
const {configureRoutes,reconcileConfigure,claimListenerConfigure,configureJobName,configureListenerRun,updateWorkspacePools} = await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
function setup() {
 const db = new DatabaseSync(':memory:');
 db.exec(`CREATE TABLE workspaces(id TEXT PRIMARY KEY,name TEXT,deleted_at INTEGER,lock_owner TEXT,fence INTEGER,state_diverged INTEGER); CREATE TABLE secret_versions(id TEXT PRIMARY KEY,workspace_id TEXT,delivery TEXT,ciphertext_sha256 TEXT); CREATE TABLE secret_delivery_audit(workspace_id,run_id,phase,attempt_nonce,fence,secret_version,delivery,ciphertext_sha256,accessed_at); INSERT INTO workspaces VALUES ('ws','workspace',NULL,NULL,0,0); INSERT INTO secret_versions VALUES ('sec','ws','configure-credentials',NULL);`);
 db.exec(readFileSync('migrations/0035_configure_runs.sql','utf8'));
 db.exec("CREATE TABLE listener_pools (id TEXT PRIMARY KEY); CREATE TABLE private_listeners (id TEXT PRIMARY KEY, revoked INTEGER, fingerprint TEXT, expires_at INTEGER); CREATE TABLE listener_certificates (listener_id TEXT, fingerprint TEXT, expires_at INTEGER); CREATE TABLE listener_names (listener_id TEXT, pool_id TEXT)");
 db.exec(readFileSync('migrations/0036_configure_listener_pools.sql','utf8'));
 const env = {ADMIN_TOKEN:'admin',RUNNER_TOKEN:'runner-root',CONFIGURE_RUNNER_TOKEN:'hosted',CONFIGURE_LISTENER_TOKEN:'listener',ANSIBLE_CONFIGURE_ENABLED:'true',CONFIGURE_PRIVATE_LEASE_SECONDS:'5',DB:{prepare(sql){return {async run(){db.prepare(sql).run()},async all(){return {results:db.prepare(sql).all()}},bind(...args){return {async first(){return db.prepare(sql).get(...args) ?? null},async run(){db.prepare(sql).run(...args)},async all(){return {results:db.prepare(sql).all(...args)}}}}}}}};
 return {db,env};
}
function req(path,method='GET',token='admin',data,headers={}) {return new Request('https://example'+path,{method,headers:{authorization:'Bearer '+token,...headers},...(data === undefined ? {} : {body:JSON.stringify(data)})});}
test('configure workspace lock, private claim and cancellation',async()=>{
 const {db,env}=setup(); const path='/api/v1/workspaces/ws/configure-runs'; const create=await configureRoutes(req(path,'POST','admin',{'secret-version':'sec',playbook:'x',inventory:{},execution:'private'}),env,path); const {data}=await create.json();
 assert.equal(db.prepare('SELECT lock_owner FROM workspaces').get().lock_owner,'configure:'+data.id);
 await assert.rejects(configureRoutes(req(path,'POST','admin',{'secret-version':'sec',playbook:'x',inventory:{}}),env,path),e=>e.status===409);
 const claim=await configureRoutes(req('/internal/configure/claim','POST','listener',{}, {'x-terrapod-run':data.id}),env,'/internal/configure/claim'); const {id,token}=await claim.json(); assert.equal(id,data.id);
 const config='/internal/configure/runs/'+id+'/config'; assert.deepEqual(await (await configureRoutes(req(config,'GET',token),env,config)).json(),{playbook:'x',inventory:{}});
 const cancel='/api/v1/configure-runs/'+id+'/actions/cancel'; await configureRoutes(req(cancel,'POST'),env,cancel); assert.equal(db.prepare('SELECT lock_owner FROM workspaces').get().lock_owner,null); await assert.rejects(configureRoutes(req(config,'GET',token),env,config),e=>e.status===403);
});
test('expired lease is failed and releases workspace',async()=>{
 const {db,env}=setup(); const path='/api/v1/workspaces/ws/configure-runs'; await configureRoutes(req(path,'POST','admin',{'secret-version':'sec',playbook:'x',inventory:{},execution:'private'}),env,path); await configureRoutes(req('/internal/configure/claim','POST','listener',{}),env,'/internal/configure/claim'); db.exec('UPDATE configure_runs SET lease_expires=unixepoch()'); await reconcileConfigure(env); assert.equal(db.prepare('SELECT status FROM configure_runs').get().status,'failed'); assert.equal(db.prepare('SELECT lock_owner FROM workspaces').get().lock_owner,null);
});

test('hosted claim accepts an empty body stream forwarded by Workers', async () => {
  const { env } = setup();
  const path = '/api/v1/workspaces/ws/configure-runs';
  const admitted = await configureRoutes(req(path, 'POST', 'admin', {
    'secret-version': 'sec', playbook: 'fixture', inventory: {},
  }), env, path);
  const { data } = await admitted.json();
  const claim = '/internal/configure/claim';
  const response = await configureRoutes(new Request('https://example' + claim, {
    method: 'POST', headers: { authorization: 'Bearer hosted', 'x-terrapod-run': data.id }, body: '',
  }), env, claim);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.id, data.id);
});

test('private JSON target retains the requested workspace and empty streams still poll', async () => {
  const { db, env } = setup();
  db.exec("INSERT INTO workspaces VALUES ('ws2','second',NULL,NULL,0,0); INSERT INTO secret_versions VALUES ('sec2','ws2','configure-credentials',NULL)");
  const ids = [];
  for (const [workspace, version] of [['ws', 'sec'], ['ws2', 'sec2']]) {
    const path = '/api/v1/workspaces/' + workspace + '/configure-runs';
    const response = await configureRoutes(req(path, 'POST', 'admin', {
      'secret-version': version, playbook: 'fixture', inventory: {}, execution: 'private',
    }), env, path);
    ids.push((await response.json()).data.id);
  }
  const claim = '/internal/configure/claim';
  const targeted = await configureRoutes(req(claim, 'POST', 'listener', { id: ids[1] }), env, claim);
  assert.equal((await targeted.json()).id, ids[1]);
  const polled = await configureRoutes(new Request('https://example' + claim, {
    method: 'POST', headers: { authorization: 'Bearer listener' }, body: '',
  }), env, claim);
  assert.equal((await polled.json()).id, ids[0]);
});

test('pinned listener receives only a scoped configure-phase lease for its pool', async () => {
  const { db, env } = setup();
  const pool = 'apool-00000000-0000-0000-0000-000000000001';
  const other = 'apool-00000000-0000-0000-0000-000000000002';
  const listener = { id: 'listener-primary', namespace: 'isolated', fingerprint: 'fixture-cert', pool };
  db.prepare("INSERT INTO listener_pools VALUES (?), (?)").run(pool, other);
  db.prepare("INSERT INTO configure_listener_pools VALUES (?)").run(pool);
  await assert.rejects(updateWorkspacePools(env, undefined, 'ws', 'fixture', [pool]), e=>e.status===422);
  db.prepare("INSERT INTO private_listeners VALUES (?, 0, ?, unixepoch()+60)").run(listener.id, listener.fingerprint);
  db.prepare("INSERT INTO listener_names VALUES (?, ?)").run(listener.id, pool);

  const path = '/api/v1/workspaces/ws/configure-runs';
  const input = {'secret-version':'sec',playbook:'fixture',inventory:{},execution:'private','agent-pool-id':pool};
  const admit = value => configureRoutes(req(path,'POST','admin',value),env,path);
  await assert.rejects(admit({...input,execution:'hosted'}), e=>e.status===422);
  await assert.rejects(admit({...input,'agent-pool-id':other}), e=>e.status===409);
  const { data: run } = await (await admit(input)).json();

  const native = '/internal/configure/claim';
  assert.equal((await configureRoutes(req(native,'POST','listener',{id:run.id}),env,native)).status,204);
  assert.equal((await claimListenerConfigure(env,{...listener,pool:other})).status,204);
  assert.equal((await claimListenerConfigure(env,{...listener,fingerprint:'stale-certificate'})).status,204);
  const claim = await claimListenerConfigure(env,listener);
  const assignment = (await claim.json()).data;
  assert.equal(assignment.id,'run-'+run.id.slice(4));
  assert.equal(assignment.attributes.phase,'configure');
  assert.equal(assignment.attributes.engine,'terraform');
  assert.deepEqual(Object.keys(assignment.attributes).sort(),
    ['engine','phase','resource-cpu','resource-memory','timeout-minutes','workspace-id']);
  assert.equal((await claimListenerConfigure(env,listener)).status,204);

  const tokenPath = '/runs/'+assignment.id+'/runner-token';
  const mint = (phase, owner=listener) => configureListenerRun(req(tokenPath,'POST','unused',{phase}),env,owner,run.id,'runner-token');
  await assert.rejects(mint('plan'),e=>e.status===409);
  await assert.rejects(mint('configure',{...listener,id:'listener-other'}),e=>e.status===409);
  const minted = await mint('configure');
  assert.equal(minted.headers.get('cache-control'),'no-store');
  const { token } = await minted.json();
  assert.ok((await (await mint('configure')).json()).token===token,'Retry changed the attempt lease');

  const job = configureJobName(run.id);
  const launch = (namespace) => configureListenerRun(req('/job','POST','unused',{job_name:job,job_namespace:namespace}),env,listener,run.id,'job-launched');
  await assert.rejects(launch('other'),e=>e.status===422);
  assert.equal((await launch(listener.namespace)).status,204);
  assert.equal(db.prepare('SELECT job_name FROM configure_runs').get().job_name,job);
  const liveness = '/internal/configure/runs/'+run.id+'/liveness';
  assert.equal((await configureRoutes(req(liveness,'GET',token),env,liveness)).status,204);

  const cancel = '/api/v1/configure-runs/'+run.id+'/actions/cancel';
  await configureRoutes(req(cancel,'POST'),env,cancel);
  await assert.rejects(mint('configure'),e=>e.status===409);
  await assert.rejects(configureRoutes(req(liveness,'GET',token),env,liveness),e=>e.status===403);
});

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

let miniflare, db, origin, artifacts;
function encryptedFixture(bytes) {
  const header = Buffer.concat([Buffer.from("TPSTATE1"), randomBytes(8)]);
  function frame(content, index) {
    const counter = Buffer.alloc(4), size = Buffer.alloc(4);
    counter.writeUInt32BE(index);
    size.writeUInt32BE(content.length);
    const nonce = Buffer.concat([header.subarray(8), counter]);
    const cipher = createCipheriv("aes-256-gcm", Buffer.alloc(32, 42), nonce);
    cipher.setAAD(Buffer.concat([header, counter, size]));
    return Buffer.concat([size, cipher.update(content), cipher.final(), cipher.getAuthTag()]);
  }
  return Buffer.concat([header, frame(bytes, 0), frame(Buffer.alloc(0), 1)]);
}
before(async () => {
  const bundle = await build({ stdin: { resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
    contents: `import {tfeRunRoutes,tfeLogRoute} from './tfe-runs.ts';
import {uploadRunLog} from './run-logs.ts';
import {upstreamRunnerWrite,upstreamPlanResult,upstreamLockedArtifactRead,upstreamStateDiverged,upstreamApplyResult,upstreamPostResultArtifact,upstreamArtifactLease} from './upstream-runner.ts';
import {runByID,claimAttempt,admitRun} from './runs.ts';
import {workspacePoolInput,workspacePools,updateWorkspacePools} from './workspace-pools.ts';
import {deleteWorkspace,getDeletedWorkspace,listDeletedWorkspaces,restoreWorkspace,restoredTransfer} from './deleted-workspaces.ts';
import {deleteHistoricalState,reapDeletedStates} from './state-lifecycle.ts';
import {plaintext} from './envelope.ts';
import {reapUpstreamArtifactUploads} from './upstream-artifact-cleanup.ts';
import {upstreamArtifactTransferRoute,reapUpstreamArtifactTransfers} from './upstream-artifact-transfer.ts';
import {WorkspaceLists} from './index.ts';
export {WorkspaceLists};
import {HttpError} from './http.ts';
export default {async fetch(request,env){try{const path=new URL(request.url).pathname;
if(path.startsWith('/internal/upstream-artifacts/'))return await upstreamArtifactTransferRoute(request,env,path);
if(path==='/reap-transfers'){await reapUpstreamArtifactTransfers(env);return new Response(null,{status:204})}
if(path.startsWith('/upstream/')){const [, ,id,action]=path.split('/'); const run=await runByID(env,id); if(request.headers.get('x-stale'))await env.DB.prepare("UPDATE managed_runs SET status='cancelled' WHERE id=?").bind(id).run(); if(action==='result')return await upstreamPlanResult(request,env,run); if(action==='diverged')return await upstreamStateDiverged(request,env,run); if(action==='apply-result')return await upstreamApplyResult(request,env,run); if(['plan-log','apply-log','plan-json-output'].includes(action)){const attempt=request.headers.has('authorization')?await upstreamArtifactLease(request,env,id,action):run; const artifactEnv=request.headers.has('x-commit-fault')?{...env,DB:new Proxy(env.DB,{get(t,p){if(p==='batch')return async (...args)=>{await t.batch(...args);throw Error('simulated lost commit response')};const v=t[p];return typeof v==='function'?v.bind(t):v}})}:env; return await upstreamPostResultArtifact(request,artifactEnv,attempt,action);} if(action==='lock-read')return await upstreamLockedArtifactRead(env,run,'lock-file'); if(action==='tar-read')return await upstreamLockedArtifactRead(env,run,'plan-artifacts'); return await upstreamRunnerWrite(request,env,run,action);}
if(path==='/reap-artifacts'){await reapUpstreamArtifactUploads(env);return new Response(null,{status:204})}
if(path==='/reap'){await reapDeletedStates(env);return new Response(null,{status:204})}
if(path.startsWith('/delete-history/'))return await deleteHistoricalState(env,path.split('/')[2],path.split('/')[3],'fixture');
if(path.startsWith('/decrypt/')){const state=await env.DB.prepare('SELECT * FROM state_versions WHERE id=?').bind(path.split('/')[2]).first();
const transfer=await restoredTransfer(env,state.upload_id,state.id);if(!transfer)return new Response(null,{status:404});
const object=await env.STATE.get(state.object_key);return new Response(plaintext(object.body,env.TEST_STATE_KEY,state.plain_size))}
if(path.startsWith('/transfer/'))return Response.json(await restoredTransfer(env,path.split('/')[2],path.split('/')[3]));
if(path==='/deleted')return await listDeletedWorkspaces(env,request);
if(path.startsWith('/restore/'))return await restoreWorkspace(request,env,path.split('/')[2],'bootstrap-admin');
if(path.startsWith('/deleted/'))return request.method==='DELETE'?await deleteWorkspace(env,path.split('/')[2],'bootstrap-admin'):await getDeletedWorkspace(env,path.split('/')[2]);
if(path.startsWith('/native-run/'))return await admitRun(request,env,path.split('/')[2],'bootstrap-admin');
if(path==='/pool-list')return Response.json(await env.LISTS.getByName('lists').list({name:'%',scope:null,size:100,offset:0}));
if(path==='/workspace-create'){const data=await request.json();const pools=workspacePoolInput(data);const nonce=crypto.randomUUID();
const update=env.DB.prepare('INSERT INTO workspaces (id,name,created_at,pool_update_nonce) VALUES (?,?,unixepoch(),?) ON CONFLICT(name) DO NOTHING RETURNING *').bind(data.id,data.name,nonce);
return Response.json({created:Boolean(await updateWorkspacePools(env,update,data.id,nonce,pools))})}
if(path.startsWith('/workspace-pools/')){const id=path.split('/')[2];
if(request.method==='GET')return Response.json(await workspacePools(env,id));
const data=await request.json();const pools=workspacePoolInput(data);const nonce=crypto.randomUUID();
const update=env.DB.prepare("UPDATE workspaces SET pool_update_nonce=? WHERE id=? AND ?=1 AND (? IS NULL OR EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id=g.principal_id WHERE g.principal_id=? AND g.workspace_id=workspaces.id AND g.capability='workspace:write' AND t.token_hash=? AND t.revoked_at IS NULL AND t.expires_at>unixepoch())) RETURNING *").bind(nonce,id,data.permitted?1:0,data.principal??null,data.principal??null,data.token??null);
return Response.json({updated:Boolean(await updateWorkspacePools(env,update,id,nonce,pools))})}
if(path.startsWith('/claim/')){const claim=await claimAttempt(request.headers.has('x-primary-opt-in')?{...env,PRIMARY_PRIVATE_RUNNER:'true'}:env,path.split('/')[2]);return Response.json({id:claim?.run.id??null})}
if(path.endsWith('/upload-log')){const run=await runByID(env,path.split('/')[2]);
if(request.headers.get('x-stale'))await env.DB.prepare("UPDATE managed_runs SET status='cancelled' WHERE id=?").bind(run.id).run();
return await uploadRunLog(request,env,run)}
if(path.endsWith('/log'))return await tfeLogRoute(request,env,path);
return await tfeRunRoutes(request,env,path,async (workspace,permission)=>{
if(request.headers.get('x-workspace')!==workspace)throw new HttpError(404,'Not found');
if(permission==='state-read'&&request.headers.get('x-state-read')!=='yes')throw new HttpError(403,'Forbidden');
if(permission!=='read'&&permission!=='state-read'&&request.headers.get('x-can-write')!=='yes')throw new HttpError(403,'Forbidden')},
request.headers.get('x-principal')||'bootstrap-admin',request.headers.get('x-token-hash')||undefined);}
catch(error){return new Response(error.message,{status:error.status||500})}}};` },
    bundle: true, format: "esm", platform: "node", target: "es2024", write: false, external: ["cloudflare:workers"] });
  miniflare = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: "test", modules: [
    { type: "ESModule", path: "test.mjs", contents: bundle.outputFiles[0].text }],
    compatibilityDate: "2026-11-18", compatibilityFlags: ["nodejs_compat"], d1Databases: { DB: "db" },
    r2Buckets: { ARTIFACTS: "artifacts", STATE: "state", STAGING: "staging" },
    serviceBindings: { BROKER: async () => Response.json({key:Buffer.alloc(32,42).toString("base64url"),wrapped:"fixture-wrapped"}) }, bindings: { GRANT_SIGNING_KEY: "a".repeat(64), RUNNER_TOKEN: "b".repeat(64),
      TEST_STATE_KEY: Buffer.alloc(32, 42).toString("base64url"), TRANSFER_TOKEN:"t".repeat(64), LOCAL_STAGING:"true" },
    durableObjects: { LISTS: { className: "WorkspaceLists", useSQLite: true } },
  }] }));
  origin = (await miniflare.ready).origin;
  db = await miniflare.getD1Database("DB");
  artifacts = await miniflare.getR2Bucket("ARTIFACTS");
  for (const file of ["0001_control.sql", "0002_managed_runs.sql", "0003_secret_versions.sql", "0004_runner_pools.sql", "0005_workspace_list_revision.sql", "0007_configuration_versions.sql", "0008_listener_enrollment.sql", "0009_workspace_state.sql", "0010_identity.sql", "0011_tfe_runs.sql", "0012_configured_runs.sql", "0013_run_attempt_logs.sql", "0014_run_pool_eligibility.sql", "0016_saved_plans.sql", "0017_pool_list_revision.sql", "0018_deleted_workspaces.sql", "0021_configuration_transfers.sql", "0023_auto_apply.sql", "0024_upstream_runner.sql", "0025_restore_history.sql", "0027_state_lease_fence.sql", "0028_upstream_artifact_uploads.sql", "0029_unchanged_state.sql", "0030_upstream_artifact_transfers.sql", "0033_private_runner_opt_in.sql", "0034_secret_delivery.sql", "0035_configure_runs.sql", "0036_configure_listener_pools.sql"]) {
    const schema = await readFile(new URL("../migrations/" + file, import.meta.url), "utf8");
    for (const statement of schema.replace(/^--.*$/gm, "").trim().split(/\n(?=CREATE|ALTER|DROP)/)) await db.prepare(statement.trim()).run();
  }
});

test("upstream plan and lock receipts are immutable and fenced before plan-result", async () => {
  const {run} = await plannedRun("upstream-plan");
  const nonce=crypto.randomUUID();
  await db.prepare("UPDATE managed_runs SET status='planning', lease_nonce=?, lease_hash='lease', lease_expires=unixepoch()+300, lease_owner='hosted' WHERE id=?").bind(nonce,run).run();
  const put=(kind,value,headers={})=>fetch(origin+"/upstream/"+run+"/"+kind,{method:"PUT",headers,body:value});
  assert.equal((await put("plan-file","plan binary")).status,204);
  assert.equal((await put("plan-file","plan binary")).status,204);
  {const changed=await put("plan-file","changed plan"); assert.equal(changed.status,409,await changed.text());}
  assert.equal((await put("lock-file","provider lock")).status,204);
  assert.equal((await put("plan-artifacts","plan tarball")).status,204);
  const result=await fetch(origin+"/upstream/"+run+"/result",{method:"POST",body:JSON.stringify({has_changes:true})});
  assert.equal(result.status,200);
  assert.equal((await db.prepare("SELECT status, has_changes FROM managed_runs WHERE id=?").bind(run).first()).status,"planned");
  assert.equal((await put("lock-file","provider lock")).status,409);
  await db.prepare("UPDATE managed_runs SET status='applying', lease_nonce=?, lease_hash='apply-lease', lease_expires=unixepoch()+300 WHERE id=?").bind(crypto.randomUUID(),run).run();
  const lock=await fetch(origin+"/upstream/"+run+"/lock-read");
  assert.equal(lock.status,200); assert.equal(await lock.text(),"provider lock");
  assert.equal(await (await fetch(origin+"/upstream/"+run+"/tar-read")).text(),"plan tarball");
  assert.equal((await fetch(origin+"/upstream/"+run+"/diverged",{method:"POST"})).status,204);
  assert.equal((await fetch(origin+"/upstream/"+run+"/diverged",{method:"POST"})).status,204);
  assert.equal((await db.prepare("SELECT state_diverged FROM workspaces WHERE id=(SELECT workspace_id FROM managed_runs WHERE id=?)").bind(run).first()).state_diverged,1);
});

test("upstream artifact receipt rejects an attempt cancelled during upload", async () => {
  const {run}=await plannedRun("upstream-stale");
  await db.prepare("UPDATE managed_runs SET status='planning', lease_nonce=?, lease_hash='lease', lease_expires=unixepoch()+300, lease_owner='hosted' WHERE id=?").bind(crypto.randomUUID(),run).run();
  const response=await fetch(origin+"/upstream/"+run+"/plan-file",{method:"PUT",headers:{"x-stale":"1"},body:"plan"});
  assert.equal(response.status,409);
  assert.equal((await db.prepare("SELECT upstream_plan_key FROM run_attempts WHERE run_id=?").bind(run).first()).upstream_plan_key,null);
});

test("upstream result arriving before binary cannot authorize an apply", async () => {
  const {run}=await plannedRun("upstream-order");
  await db.prepare("UPDATE managed_runs SET status='planning', plan_digest=NULL, lease_nonce=?, lease_hash='lease', lease_expires=unixepoch()+300, lease_owner='hosted' WHERE id=?").bind(crypto.randomUUID(),run).run();
  const report=changes=>fetch(origin+"/upstream/"+run+"/result",{method:"POST",body:JSON.stringify({has_changes:changes})});
  assert.equal((await report(true)).status,200); assert.equal((await report(true)).status,200);
  assert.equal((await report(false)).status,409);
  assert.deepEqual(await db.prepare("SELECT status,plan_digest FROM managed_runs WHERE id=?").bind(run).first(),{status:'planning',plan_digest:null});
  const plan=await fetch(origin+"/upstream/"+run+"/plan-file",{method:"PUT",body:"the reviewed plan"});
  assert.equal(plan.status,204);
  const row=await db.prepare("SELECT status,plan_digest FROM managed_runs WHERE id=?").bind(run).first();
  assert.equal(row.status,'planned'); assert.ok(row.plan_digest);
  assert.equal(await (await artifacts.get(run+"/plans/"+row.plan_digest)).text(),"the reviewed plan");
  assert.equal((await fetch(origin+"/upstream/"+run+"/plan-log",{method:'PUT',body:'plan log'})).status,204);
  assert.equal((await fetch(origin+"/upstream/"+run+"/plan-log",{method:'PUT',body:'different'})).status,409);
  assert.equal((await fetch(origin+"/upstream/"+run+"/plan-json-output",{method:'PUT',body:'{"format_version":"1.0"}'})).status,204);
  assert.equal((await fetch(origin+"/upstream/"+run+"/plan-json-output",{method:'PUT',body:'bad'})).status,409);
  assert.equal((await fetch(origin+"/upstream/"+run+"/plan-log",{method:'PUT',headers:{'x-stale':'1'},body:'plan log'})).status,409);
});

test("plan artifact capability survives approval while rejecting cancellation, expiry and wrong token", async () => {
  const {run}=await plannedRun("upstream-late-plan");
  const token="runlease."+crypto.randomUUID()+crypto.randomUUID();
  const hash=createHash('sha256').update(token).digest('hex');
  await db.prepare("UPDATE managed_runs SET status='planning', plan_digest=NULL, lease_nonce=?, lease_hash=?, lease_expires=unixepoch()+300, lease_owner='hosted' WHERE id=?").bind(crypto.randomUUID(),hash,run).run();
  assert.equal((await fetch(origin+"/upstream/"+run+"/result",{method:'POST',body:JSON.stringify({has_changes:true})})).status,200);
  assert.equal((await fetch(origin+"/upstream/"+run+"/plan-file",{method:'PUT',body:'reviewed'})).status,204);
  await db.prepare("UPDATE managed_runs SET status='apply_queued', lease_hash=NULL, lease_nonce=NULL, lease_expires=NULL WHERE id=?").bind(run).run();
  const upload=(kind,auth,body)=>fetch(origin+"/upstream/"+run+"/"+kind,{method:'PUT',headers:{authorization:'Bearer '+auth},body});
  assert.equal((await upload('plan-log',token,'late log')).status,204);
  assert.equal((await upload('plan-json-output',token,'{}')).status,204);
  assert.equal((await upload('plan-log','runlease.'+crypto.randomUUID()+crypto.randomUUID(),'late log')).status,401);
  await db.prepare("UPDATE managed_runs SET status='cancelled' WHERE id=?").bind(run).run();
  assert.equal((await upload('plan-log',token,'late log')).status,401);
  await db.prepare("UPDATE managed_runs SET status='planned' WHERE id=?").bind(run).run();
  await db.prepare("UPDATE run_attempts SET artifact_token_expires=unixepoch()-1 WHERE run_id=? AND phase='plan'").bind(run).run();
  assert.equal((await upload('plan-log',token,'late log')).status,401);
});

test("large plan logs and JSON stream to immutable receipts and support range reads", async () => {
  const {workspace,run}=await plannedRun("streamed-artifacts");
  const token="runlease."+crypto.randomUUID()+crypto.randomUUID();
  const tokenHash=createHash('sha256').update(token).digest('hex');
  await db.prepare("UPDATE managed_runs SET status='planning', plan_digest=NULL, lease_nonce=?, lease_hash=?, lease_expires=unixepoch()+300, lease_owner='hosted' WHERE id=?").bind(crypto.randomUUID(),tokenHash,run).run();
  const endpoint=origin+"/upstream/"+run+"/";
  assert.equal((await fetch(endpoint+"result",{method:'POST',body:JSON.stringify({has_changes:true})})).status,200);
  assert.equal((await fetch(endpoint+"plan-file",{method:'PUT',body:'reviewed'})).status,204);
  const log=Buffer.alloc(6*1024*1024+7, 0x41); log[log.length-1]=0x5a;
  const upload=()=>fetch(endpoint+'plan-log',{method:'PUT',headers:{authorization:'Bearer '+token},body:log});
  const pair=await Promise.all([upload(),upload()]); assert.deepEqual(pair.map(r=>r.status),[204,204]);
  const receipt=await db.prepare("SELECT log_key,log_sha256 FROM run_attempts WHERE run_id=? AND phase='plan'").bind(run).first();
  assert.equal(receipt.log_sha256,createHash('sha256').update(log).digest('hex'));
  assert.equal((await artifacts.head(receipt.log_key)).size,log.length);
  const other=await fetch(endpoint+'plan-log',{method:'PUT',headers:{authorization:'Bearer '+token},body:Buffer.alloc(log.length,0x42)});
  assert.equal(other.status,409);
  assert.equal((await db.prepare("SELECT log_key FROM run_attempts WHERE run_id=? AND phase='plan'").bind(run).first()).log_key,receipt.log_key);
  const plan=await (await fetch(origin+`/api/tfe/v2/plans/plan-${run.slice(4)}`,{headers:{'x-workspace':workspace}})).json();
  const readURL=new URL(plan.data.attributes["log-read-url"]); readURL.searchParams.set('offset',String(log.length-1)); readURL.searchParams.set('limit','5');
  const read=await fetch(readURL);
  assert.equal(read.status,200); assert.deepEqual(Buffer.from(await read.arrayBuffer()),Buffer.from([0x41,0x5a,3]));
  const json=Buffer.from('{"data":"'+ 'x'.repeat(5*1024*1024) +'"}');
  assert.equal((await fetch(endpoint+'plan-json-output',{method:'PUT',headers:{authorization:'Bearer '+token},body:json})).status,204);
  const j=await db.prepare("SELECT upstream_json_key FROM run_attempts WHERE run_id=? AND phase='plan'").bind(run).first();
  assert.equal((await artifacts.head(j.upstream_json_key)).size,json.length);
});

test("encrypted gateway artifacts reserve, stage and commit under the attempt lease", async () => {
  const {workspace,run}=await plannedRun("encrypted-gateway-log"), nonce=crypto.randomUUID();
  const token="runlease."+crypto.randomUUID()+crypto.randomUUID(), authorization='Bearer '+token;
  await db.prepare("UPDATE managed_runs SET status='planning',lease_nonce=?,lease_hash=?,lease_expires=unixepoch()+300,lease_owner='hosted' WHERE id=?")
    .bind(nonce,createHash('sha256').update(token).digest('hex'),run).run();
  const base=origin+'/internal/upstream-artifacts/'+run+'/plan-log', gateway='Bearer '+'t'.repeat(64);
  const start=await fetch(base+'/start',{method:'POST',headers:{authorization:gateway},body:JSON.stringify({authorization})});
  assert.equal(start.status,200,await start.clone().text()); const ticket=await start.json();
  const plain=Buffer.from('encrypted runner log with secrets'), ciphertext=encryptedFixture(plain);
  const staged=await fetch(base+'/stage/'+ticket.transferId,{method:'PUT',headers:{authorization:gateway},body:ciphertext});
  assert.equal(staged.status,200); const etag=staged.headers.get('etag');
  const commit=()=>fetch(base+'/commit/'+ticket.transferId,{method:'POST',headers:{authorization:gateway},body:JSON.stringify({size:plain.length,sha256:createHash('sha256').update(plain).digest('hex'),etag})});
  assert.equal((await commit()).status,200); assert.equal((await commit()).status,200);
  const receipt=await db.prepare("SELECT log_key,log_transfer_id,log_plain_size FROM run_attempts WHERE run_id=? AND phase='plan'").bind(run).first();
  assert.equal(receipt.log_transfer_id,ticket.transferId); assert.equal(receipt.log_plain_size,plain.length);
  const encrypted=Buffer.from(await (await artifacts.get(receipt.log_key)).arrayBuffer());
  assert.ok(!encrypted.includes(plain));
  const phase=await (await fetch(origin+'/api/tfe/v2/plans/plan-'+run.slice(4),{headers:{'x-workspace':workspace}})).json();
  const url=new URL(phase.data.attributes['log-read-url']);url.searchParams.set('offset','11');url.searchParams.set('limit','8');
  const response=await fetch(url);assert.equal(response.status,200);assert.equal(Buffer.from(await response.arrayBuffer()).toString(),plain.subarray(10,18).toString());
  const framedPlain = Buffer.concat([Buffer.from([2]), plain]);
  const actual = [];
  for (let offset=0; offset<framedPlain.length; offset++) {
    url.searchParams.set('offset',String(offset));url.searchParams.set('limit','1');
    actual.push(Buffer.from(await (await fetch(url)).arrayBuffer()));
  }
  assert.deepEqual(Buffer.concat(actual),framedPlain);
  const transfer=await db.prepare("SELECT staging_key,object_key FROM upstream_artifact_transfers WHERE id=?").bind(ticket.transferId).first();
  assert.equal((await db.prepare("SELECT count(*) AS n FROM upstream_artifact_uploads WHERE object_key=?").bind(transfer.object_key).first()).n,0);
  await db.prepare("UPDATE upstream_artifact_transfers SET expires_at=unixepoch()-1 WHERE id=?").bind(ticket.transferId).run();
  assert.equal((await fetch(origin+'/reap-transfers')).status,204);
  assert.equal(await (await miniflare.getR2Bucket('STAGING')).head(transfer.staging_key),null);
  assert.ok(await artifacts.head(receipt.log_key));
});

test("encrypted JSON output requires state-read authorization", async () => {
  const {workspace,run}=await plannedRun("encrypted-gateway-json"), nonce=crypto.randomUUID();
  const token="runlease."+crypto.randomUUID()+crypto.randomUUID(), authorization='Bearer '+token;
  await db.prepare("UPDATE managed_runs SET status='planning',lease_nonce=?,lease_hash=?,lease_expires=unixepoch()+300,lease_owner='hosted' WHERE id=?")
    .bind(nonce,createHash('sha256').update(token).digest('hex'),run).run();
  const base=origin+'/internal/upstream-artifacts/'+run+'/plan-json-output', gateway='Bearer '+'t'.repeat(64);
  const ticket=await (await fetch(base+'/start',{method:'POST',headers:{authorization:gateway},body:JSON.stringify({authorization})})).json();
  const plain=Buffer.from('{"secret":"sensitive fixture"}');
  const stage=await fetch(base+'/stage/'+ticket.transferId,{method:'PUT',headers:{authorization:gateway},body:encryptedFixture(plain)});
  const commit=await fetch(base+'/commit/'+ticket.transferId,{method:'POST',headers:{authorization:gateway},body:JSON.stringify({size:plain.length,sha256:createHash('sha256').update(plain).digest('hex'),etag:stage.headers.get('etag')})});
  assert.equal(commit.status,200);
  const path=origin+'/api/tfe/v2/plans/plan-'+run.slice(4)+'/json-output';
  assert.equal((await fetch(path,{headers:{'x-workspace':workspace}})).status,403);
  const response=await fetch(path,{headers:{'x-workspace':workspace,'x-state-read':'yes'}});
  assert.equal(response.status,200);assert.equal(await response.text(),plain.toString());
  const plan=await (await fetch(origin+'/api/tfe/v2/plans/plan-'+run.slice(4),{headers:{'x-workspace':workspace}})).json();
  assert.equal(plan.data.attributes['has-json-output'],true);
});

test("gateway artifact commit rejects a cancelled attempt after encrypted staging", async () => {
  const {run}=await plannedRun("encrypted-gateway-stale"), nonce=crypto.randomUUID();
  const token="runlease."+crypto.randomUUID()+crypto.randomUUID(), authorization='Bearer '+token;
  await db.prepare("UPDATE managed_runs SET status='planning',lease_nonce=?,lease_hash=?,lease_expires=unixepoch()+300,lease_owner='hosted' WHERE id=?")
    .bind(nonce,createHash('sha256').update(token).digest('hex'),run).run();
  const base=origin+'/internal/upstream-artifacts/'+run+'/plan-log', gateway='Bearer '+'t'.repeat(64);
  const ticket=await (await fetch(base+'/start',{method:'POST',headers:{authorization:gateway},body:JSON.stringify({authorization})})).json();
  const plain=Buffer.from('stale payload'); const staged=await fetch(base+'/stage/'+ticket.transferId,{method:'PUT',headers:{authorization:gateway},body:encryptedFixture(plain)});
  await db.prepare("UPDATE managed_runs SET status='cancelled' WHERE id=?").bind(run).run();
  const commit=await fetch(base+'/commit/'+ticket.transferId,{method:'POST',headers:{authorization:gateway},body:JSON.stringify({size:plain.length,sha256:createHash('sha256').update(plain).digest('hex'),etag:staged.headers.get('etag')})});
  assert.equal(commit.status,409); assert.equal((await db.prepare("SELECT log_key FROM run_attempts WHERE run_id=? AND phase='plan'").bind(run).first()).log_key,null);
  const transfer=await db.prepare("SELECT staging_key,object_key FROM upstream_artifact_transfers WHERE id=?").bind(ticket.transferId).first();
  assert.ok(await artifacts.head(transfer.object_key));
  await db.prepare("UPDATE upstream_artifact_transfers SET expires_at=unixepoch()-1 WHERE id=?").bind(ticket.transferId).run();
  await db.prepare("UPDATE upstream_artifact_uploads SET expires_at=unixepoch()-1 WHERE object_key=?").bind(transfer.object_key).run();
  assert.equal((await fetch(origin+'/reap-artifacts')).status,204); assert.equal((await fetch(origin+'/reap-transfers')).status,204);
  assert.equal(await artifacts.head(transfer.object_key),null);
  assert.equal(await (await miniflare.getR2Bucket('STAGING')).head(transfer.staging_key),null);
});

test("lost database commit response never deletes the accepted artifact", async () => {
  const {run}=await plannedRun("artifact-ambiguous-commit"), nonce=crypto.randomUUID();
  await db.prepare("UPDATE managed_runs SET status='planning',lease_nonce=?,lease_hash='lease',lease_expires=unixepoch()+300,lease_owner='hosted' WHERE id=?").bind(nonce,run).run();
  const url=origin+'/upstream/'+run+'/plan-log';
  const first=await fetch(url,{method:'PUT',headers:{'x-commit-fault':'1'},body:'durable log'});
  assert.equal(first.status,500);
  const accepted=await db.prepare("SELECT log_key FROM run_attempts WHERE run_id=? AND phase='plan'").bind(run).first();
  assert.ok(accepted.log_key); assert.equal(await (await artifacts.get(accepted.log_key)).text(),'durable log');
  assert.equal((await fetch(url,{method:'PUT',body:'durable log'})).status,204);
  assert.equal((await db.prepare("SELECT log_key FROM run_attempts WHERE run_id=? AND phase='plan'").bind(run).first()).log_key,accepted.log_key);
  assert.equal((await fetch(origin+'/reap-artifacts')).status,204);
  assert.ok(await artifacts.head(accepted.log_key));
});

test("orphan reconciliation claims expired artifact writes without deleting committed or active content", async () => {
  const {run}=await plannedRun("orphan-artifacts"), nonce=crypto.randomUUID();
  await db.prepare("UPDATE managed_runs SET status='planning',lease_nonce=?,lease_hash='lease',lease_expires=unixepoch()+300,lease_owner='hosted' WHERE id=?").bind(nonce,run).run();
  const orphan=run+'/orphan-after-object', live=run+'/accepted-log', pending=run+'/active-write';
  for (const key of [orphan,live,pending]) await artifacts.put(key,'fixture');
  await db.prepare("UPDATE run_attempts SET log_key=? WHERE run_id=? AND phase='plan'").bind(live,run).run();
  for (const [key,expiration] of [[orphan,-1],[live,-1],[pending,300]]) {
    await db.prepare("INSERT INTO upstream_artifact_uploads (object_key,run_id,phase,nonce,expires_at,status) VALUES (?,?,'plan',?,unixepoch()+?,'writing')").bind(key,run,nonce,expiration).run();
  }
  assert.equal((await fetch(origin+'/reap-artifacts')).status,204);
  assert.equal(await artifacts.head(orphan),null);
  assert.ok(await artifacts.head(live)); assert.ok(await artifacts.head(pending));
  assert.equal((await db.prepare("SELECT status FROM upstream_artifact_uploads WHERE object_key=?").bind(orphan).first()).status,'deleting');
  const accepted=await db.prepare("UPDATE run_attempts SET upstream_json_key=? WHERE run_id=? AND EXISTS (SELECT 1 FROM upstream_artifact_uploads WHERE object_key=? AND status='writing' AND expires_at>unixepoch()) RETURNING run_id").bind(orphan,run,orphan).first();
  assert.equal(accepted,null);
  await artifacts.put(orphan,'late upload finish');
  assert.equal((await fetch(origin+'/reap-artifacts')).status,204);
  assert.equal(await artifacts.head(orphan),null);
});

test("cancellation during a streamed log upload cannot commit its receipt", async () => {
  const {run}=await plannedRun("stream-cancel-race");
  const token="runlease."+crypto.randomUUID()+crypto.randomUUID();
  const tokenHash=createHash('sha256').update(token).digest('hex');
  await db.prepare("UPDATE managed_runs SET status='planning',lease_nonce=?,lease_hash=?,lease_expires=unixepoch()+300,lease_owner='hosted' WHERE id=?").bind(crypto.randomUUID(),tokenHash,run).run();
  let finish;
  const stream=new ReadableStream({start(controller){
    controller.enqueue(new Uint8Array(1024*1024));
    finish=()=>{controller.enqueue(new Uint8Array(1024*1024));controller.close()};
  }});
  const response=fetch(origin+"/upstream/"+run+"/plan-log",{method:'PUT',duplex:'half',headers:{authorization:'Bearer '+token,'content-length':String(2*1024*1024)},body:stream});
  await new Promise(resolve=>setTimeout(resolve,80));
  await db.prepare("UPDATE managed_runs SET status='cancelled' WHERE id=?").bind(run).run();
  finish();
  assert.equal((await response).status,409);
  assert.equal((await db.prepare("SELECT log_key FROM run_attempts WHERE run_id=? AND phase='plan'").bind(run).first()).log_key,null);
  assert.equal((await artifacts.list({prefix:run+'/log/'})).objects.length,0);
});

test("upstream plan-only result settles without binary and apply without state fails closed", async () => {
  const spec=await plannedRun("upstream-speculative");
  await db.prepare("UPDATE managed_runs SET status='planning', plan_only=1, lease_nonce=?, lease_hash='lease', lease_expires=unixepoch()+300, lease_owner='hosted' WHERE id=?").bind(crypto.randomUUID(),spec.run).run();
  const report=()=>fetch(origin+"/upstream/"+spec.run+"/result",{method:'POST',body:JSON.stringify({has_changes:true})});
  assert.equal((await report()).status,200); assert.equal((await report()).status,200);
  const row=await db.prepare("SELECT status,has_changes FROM managed_runs WHERE id=?").bind(spec.run).first();
  assert.deepEqual(row,{status:'applied',has_changes:1});
  assert.equal((await fetch(origin+"/upstream/"+spec.run+"/plan-json-output",{method:'PUT',body:'{}'})).status,204);
  const applying=await plannedRun("upstream-apply");
  await db.prepare("UPDATE managed_runs SET status='applying', lease_nonce=?, lease_hash='apply', lease_expires=unixepoch()+300, lease_owner='hosted' WHERE id=?").bind(crypto.randomUUID(),applying.run).run();
  {const response=await fetch(origin+"/upstream/"+applying.run+"/apply-result",{method:'POST'});assert.equal(response.status,409,await response.text());}
  assert.equal((await db.prepare("SELECT status FROM managed_runs WHERE id=?").bind(applying.run).first()).status,'state_diverged');
});

test("attempt log receipt rejects changed content and stale leases", async () => {
  const { workspace, run } = await plannedRun("tfe-logs");
  const nonce = crypto.randomUUID();
  await db.prepare("UPDATE managed_runs SET status='planning', lease_nonce=?, lease_hash='hash', lease_expires=unixepoch()+300, lease_owner='hosted' WHERE id=?")
    .bind(nonce, run).run();
  const upload = (content, headers = {}) => fetch(origin + "/internal/" + run + "/upload-log", {
    method: "PUT", headers, body: content,
  });
  assert.equal((await upload("accepted log")).status, 204);
  assert.equal((await upload("accepted log")).status, 204);
  assert.equal((await upload("different log")).status, 409);
  assert.equal((await upload("accepted log", { "x-stale": "yes" })).status, 409);
  const receipt = await db.prepare("SELECT log_key FROM run_attempts WHERE run_id=? AND phase='plan'").bind(run).first();
  assert.equal(await (await artifacts.get(receipt.log_key)).text(), "accepted log");
  assert.equal((await db.prepare("SELECT lock_owner FROM workspaces WHERE id=?").bind(workspace).first()).lock_owner, null);
});

test("workspace deletion preserves history, revokes tokens and fences stale writes", async () => {
  const workspace = "ws-" + crypto.randomUUID(), version = "sv-" + crypto.randomUUID();
  await db.prepare("INSERT INTO workspaces (id,name,created_at) VALUES (?, 'deletion-fixture', unixepoch())").bind(workspace).run();
  await db.prepare("INSERT INTO state_versions (id,workspace_id,actor,fence,serial,lineage,md5,grant_expires,created_at,committed_at)" +
    " VALUES (?,?,'actor',0,1,'lineage',?,unixepoch()+300,unixepoch(),unixepoch())").bind(version, workspace, "a".repeat(32)).run();
  await db.prepare("UPDATE workspaces SET latest_version=? WHERE id=?").bind(version, workspace).run();
  await db.prepare("INSERT INTO workspace_tokens VALUES ('test-token', ?, 'principal')").bind(workspace).run();
  const run = "run-" + crypto.randomUUID();
  await db.prepare("INSERT INTO managed_runs (id,workspace_id,actor,status,created_at,updated_at) VALUES (?,?,'actor','queued',unixepoch(),unixepoch())")
    .bind(run, workspace).run();
  assert.equal((await fetch(origin + "/deleted/" + workspace, { method: "DELETE" })).status, 409);
  await db.prepare("UPDATE managed_runs SET status='cancelled' WHERE id=?").bind(run).run();
  assert.equal((await fetch(origin + "/deleted/" + workspace, { method: "DELETE" })).status, 204);
  const marker = (await (await fetch(origin + "/deleted/" + workspace)).json()).data;
  assert.equal(marker.type, "deleted-workspaces");
  assert.equal(marker.id, workspace.slice(3));
  assert.equal(marker.attributes["workspace-name"], "deletion-fixture");
  assert.equal(marker.attributes["state-versions-available"], 1);
  assert.equal(marker.attributes["marker-reason"], "deleted");
  assert.equal(marker.attributes["last-serial"], 1);
  assert.deepEqual(marker.attributes["variable-names"], []);
  const bare = await (await fetch(origin + "/deleted/" + workspace.slice(3))).json();
  assert.deepEqual(bare.data, marker);
  const page = await (await fetch(origin + "/deleted?page%5Bsize%5D=1&page%5Bnumber%5D=1")).json();
  assert.equal(page.meta.pagination["page-size"], 1);
  assert.equal(page.meta.pagination["current-page"], 1);
  assert.equal(page.data.length, 1);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM workspace_tokens WHERE workspace_id=?").bind(workspace).first()).n, 0);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM audit WHERE workspace_id=? AND action='workspace.delete'").bind(workspace).first()).n, 1);
  await assert.rejects(db.prepare("INSERT INTO state_versions (id,workspace_id,actor,fence,serial,lineage,md5,grant_expires,created_at)" +
    " VALUES (?,?,'actor',0,2,'lineage',?,unixepoch()+300,unixepoch())").bind("sv-" + crypto.randomUUID(), workspace, "b".repeat(32)).run());
});

test("concurrent restores preserve latest pointer and reference-aware object retention", async () => {
  const workspace = "ws-" + crypto.randomUUID();
  await db.prepare("INSERT INTO workspaces (id,name,created_at) VALUES (?, 'restore-fixture', unixepoch())").bind(workspace).run();
  const bucket = await miniflare.getR2Bucket("STATE");
  const versions = [];
  for (let serial = 1; serial <= 2; serial++) {
    const version = "sv-" + crypto.randomUUID(), transfer = "upl-" + crypto.randomUUID(), key = workspace + "/" + version;
    const cleartext = Buffer.from(JSON.stringify({ version: 4, serial, lineage: "lineage" }));
    await bucket.put(key, encryptedFixture(cleartext));
    await db.prepare("INSERT INTO state_versions (id,workspace_id,actor,fence,serial,lineage,md5,grant_expires,created_at,committed_at,upload_id,object_key,plain_size)" +
      " VALUES (?,?,'actor',0,?,'lineage',?,unixepoch()+300,unixepoch(),unixepoch(),?,?,?)")
      .bind(version, workspace, serial, "a".repeat(32), transfer, key, cleartext.length).run();
    await db.prepare("INSERT INTO transfers (id,version_id,wrapped_key,expires_at) VALUES (?,?,'wrapped',unixepoch()+300)")
      .bind(transfer, version).run();
    versions.push({ version, transfer, key });
  }
  await db.prepare("UPDATE workspaces SET latest_version=? WHERE id=?").bind(versions[1].version, workspace).run();
  assert.equal((await fetch(origin + "/deleted/" + workspace, { method: "DELETE" })).status, 204);
  const restore = () => fetch(origin + "/restore/" + workspace, { method: "POST", body: "{}" });
  await db.prepare("INSERT INTO state_object_deletion_claims VALUES (?, 'fixture-claim', unixepoch()+300)").bind(versions[0].key).run();
  assert.equal((await restore()).status, 409);
  assert.equal((await db.prepare("SELECT restored_workspace_id FROM deleted_workspaces WHERE workspace_id=?").bind(workspace).first()).restored_workspace_id, null);
  const concurrentWorkspace = "ws-" + crypto.randomUUID();
  await db.prepare("INSERT INTO workspaces (id,name,created_at) VALUES (?, 'claimed-object-test', unixepoch())")
    .bind(concurrentWorkspace).run();
  await assert.rejects(db.prepare("INSERT INTO state_versions (id,workspace_id,actor,fence,serial,lineage,md5,grant_expires,created_at,object_key)" +
    " VALUES (?,?,'actor',0,3,'lineage',?,unixepoch()+300,unixepoch(),?)")
    .bind("sv-" + crypto.randomUUID(), concurrentWorkspace, "a".repeat(32), versions[0].key).run());
  await db.prepare("DELETE FROM state_object_deletion_claims WHERE object_key=?").bind(versions[0].key).run();
  const results = await Promise.all([restore(), restore()]);
  assert.deepEqual(results.map(response => response.status).sort(), [201, 409]);
  const restored = (await results.find(response => response.status === 201).json()).data;
  const restoredID = restored.id;
  assert.deepEqual(restored.attributes, { name: "restore-fixture", "restored-from": workspace.slice(3),
    "state-versions-restored": 2, "state-versions-skipped": [], suppressed: [], "dropped-references": [] });
  const rows = (await db.prepare("SELECT id, serial, source_version_id, object_key FROM state_versions WHERE workspace_id=? ORDER BY serial")
    .bind(restoredID).all()).results;
  assert.equal(rows.length, 2);
  assert.equal(rows[0].source_version_id, versions[0].version);
  assert.equal(rows[1].source_version_id, versions[1].version);
  assert.equal((await (await fetch(origin + "/decrypt/" + rows[1].id)).json()).serial, 2);
  assert.equal((await db.prepare("SELECT latest_version FROM workspaces WHERE id=?").bind(restoredID).first()).latest_version, rows[1].id);
  assert.equal((await (await fetch(origin + "/transfer/" + versions[0].transfer + "/" + rows[0].id)).json()).version_id, versions[0].version);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM outbox WHERE workspace_id=?").bind(restoredID).first()).n, 2);
  await db.prepare("UPDATE state_versions SET deleted_at=unixepoch(), deleted_by='test' WHERE id=?").bind(versions[0].version).run();
  assert.equal((await fetch(origin + "/reap")).status, 204);
  assert.ok(await bucket.head(versions[0].key));
  await db.prepare("UPDATE state_versions SET deleted_at=unixepoch(), deleted_by='test' WHERE id=?").bind(rows[0].id).run();
  assert.equal((await fetch(origin + "/reap")).status, 204);
  assert.ok(await bucket.head(versions[0].key), "recoverable deleted workspace retains its object");
  await db.prepare("UPDATE deleted_workspaces SET deleted_at=unixepoch()-31*24*60*60 WHERE workspace_id=?").bind(workspace).run();
  assert.equal((await fetch(origin + "/reap")).status, 204);
  assert.equal(await bucket.head(versions[0].key), null);
  assert.ok(await bucket.head(versions[1].key));
});

test("restore reports missing history and force records each restore without losing the current pointer", async () => {
  const workspace = "ws-" + crypto.randomUUID(), bucket = await miniflare.getR2Bucket("STATE");
  await db.prepare("INSERT INTO workspaces (id,name,created_at) VALUES (?, 'missing-history', unixepoch())").bind(workspace).run();
  const ids = [];
  for (let serial = 1; serial <= 2; serial++) {
    const id = "sv-" + crypto.randomUUID(), upload = "upl-" + crypto.randomUUID(), key = workspace + "/" + id;
    await bucket.put(key, encryptedFixture(Buffer.from(JSON.stringify({version:4,serial,lineage:"missing"}))));
    await db.prepare("INSERT INTO state_versions (id,workspace_id,actor,fence,serial,lineage,md5,grant_expires,created_at,committed_at,upload_id,object_key,plain_size) VALUES (?,?,'actor',0,?,'missing',?,unixepoch()+300,unixepoch(),unixepoch(),?,?,1)")
      .bind(id,workspace,serial,"a".repeat(32),upload,key).run();
    await db.prepare("INSERT INTO transfers (id,version_id,wrapped_key,expires_at) VALUES (?,?,'wrapped',unixepoch()+300)").bind(upload,id).run();
    ids.push({id,key});
  }
  await db.prepare("UPDATE workspaces SET latest_version=? WHERE id=?").bind(ids[1].id,workspace).run();
  assert.equal((await fetch(origin + "/deleted/" + workspace,{method:"DELETE"})).status,204);
  await bucket.delete(ids[1].key);
  assert.equal((await fetch(origin + "/restore/" + workspace,{method:"POST",body:"{}"})).status,409, "missing current state is never replaced by an older version");
  await bucket.put(ids[1].key, encryptedFixture(Buffer.from("current")));
  await bucket.delete(ids[0].key);
  const first = await fetch(origin + "/restore/" + workspace,{method:"POST",body:"{}"});
  assert.equal(first.status,201);
  const firstResult = (await first.json()).data;
  assert.equal(firstResult.attributes["state-versions-restored"],1);
  assert.equal(firstResult.attributes["state-versions-skipped"][0].key,ids[0].key);
  assert.equal((await fetch(origin + "/restore/" + workspace,{method:"POST",body:"{}"})).status,409);
  const forced = await fetch(origin + "/restore/" + workspace,{method:"POST",body:JSON.stringify({data:{attributes:{force:true}}})});
  assert.equal(forced.status,201);
  const secondResult = (await forced.json()).data;
  assert.notEqual(secondResult.id,firstResult.id);
  const marker = (await (await fetch(origin + "/deleted/" + workspace)).json()).data.attributes;
  assert.deepEqual(new Set(marker["restored-to"]),new Set([firstResult.id,secondResult.id]));
  assert.equal(marker["restored-by"],"bootstrap-admin");
});

test("historical deletion racing restore never removes referenced ciphertext", async () => {
  const workspace = "ws-" + crypto.randomUUID(), bucket = await miniflare.getR2Bucket("STATE");
  await db.prepare("INSERT INTO workspaces (id,name,created_at) VALUES (?, 'restore-delete-race', unixepoch())").bind(workspace).run();
  const states = [];
  for (let serial = 1; serial <= 2; serial++) {
    const version = "sv-" + crypto.randomUUID(), transfer = "upl-" + crypto.randomUUID(), key = workspace + "/" + version;
    const clear = Buffer.from(JSON.stringify({ version: 4, serial, lineage: "race" }));
    await bucket.put(key, encryptedFixture(clear));
    await db.prepare("INSERT INTO state_versions (id,workspace_id,actor,fence,serial,lineage,md5,grant_expires,created_at,committed_at,upload_id,object_key,plain_size)" +
      " VALUES (?,?,'actor',0,?,'race',?,unixepoch()+300,unixepoch(),unixepoch(),?,?,?)")
      .bind(version, workspace, serial, "a".repeat(32), transfer, key, clear.length).run();
    await db.prepare("INSERT INTO transfers (id,version_id,wrapped_key,expires_at) VALUES (?,?,'wrapped',unixepoch()+300)")
      .bind(transfer, version).run();
    states.push({ version, key });
  }
  await db.prepare("UPDATE workspaces SET latest_version=? WHERE id=?").bind(states[1].version, workspace).run();
  assert.equal((await fetch(origin + "/deleted/" + workspace, { method: "DELETE" })).status, 204);
  const startRestore = () => fetch(origin + "/restore/" + workspace, { method: "POST", body: "{}" });
  const [initial, deletion] = await Promise.all([startRestore(), fetch(origin + "/delete-history/" + states[0].version + "/" + workspace)]);
  assert.equal(deletion.status, 204);
  const result = initial.status === 409 ? await startRestore() : initial;
  assert.equal(result.status, 201);
  const restoredID = (await result.json()).data.id;
  await fetch(origin + "/reap");
  const restored = (await db.prepare("SELECT id,serial,object_key FROM state_versions WHERE workspace_id=? ORDER BY serial")
    .bind(restoredID).all()).results;
  assert.equal(restored.at(-1).serial, 2);
  for (const state of restored) {
    assert.ok(await bucket.head(state.object_key));
    assert.equal((await (await fetch(origin + "/decrypt/" + state.id)).json()).serial, state.serial);
  }
});
after(async () => miniflare?.dispose());

test("private pool eligibility is snapshotted and enforced during claim", async () => {
  const workspace = "ws-" + crypto.randomUUID(), run = "run-" + crypto.randomUUID();
  const pools = ["apool-" + crypto.randomUUID(), "apool-" + crypto.randomUUID()];
  const listeners = ["listener-" + crypto.randomUUID(), "listener-" + crypto.randomUUID()];
  await db.prepare("INSERT INTO workspaces (id,name,created_at) VALUES (?, 'pool-affinity', unixepoch())").bind(workspace).run();
  for (let i = 0; i < 2; i++) {
    await db.prepare("INSERT INTO listener_pools VALUES (?,?, 'default', unixepoch())").bind(pools[i], "pool-" + i).run();
    await db.prepare("INSERT INTO private_listeners (id,namespace,fingerprint,public_key,expires_at) VALUES (?, 'default', ?, 'key', unixepoch()+300)")
      .bind(listeners[i], "fingerprint-" + i).run();
    await db.prepare("INSERT INTO listener_names VALUES (?, ?, ?)").bind("listener-" + i, pools[i], listeners[i]).run();
  }
  await db.prepare("INSERT INTO workspace_pool_assignments VALUES (?, ?, 0)").bind(workspace, pools[0]).run();
  await db.prepare("INSERT INTO managed_runs (id,workspace_id,actor,status,runner_policy,created_at,updated_at) VALUES (?,?,'actor','queued','either',unixepoch(),unixepoch())")
    .bind(run, workspace).run();
  await db.prepare("DELETE FROM workspace_pool_assignments WHERE workspace_id=?").bind(workspace).run();
  await db.prepare("INSERT INTO workspace_pool_assignments VALUES (?, ?, 0)").bind(workspace, pools[1]).run();
  const claim = async owner => (await (await fetch(origin + "/claim/" + owner)).json()).id;
  assert.equal(await claim("hosted"), null);
  assert.equal(await claim(listeners[1]), null);
  assert.equal(await claim(listeners[0]), run);
  assert.equal(await claim(listeners[0]), null);
});

test("primary private claims require an opted-in current workspace and pool", async () => {
  const workspace = "ws-" + crypto.randomUUID(), run = "run-" + crypto.randomUUID();
  const pool = "apool-" + crypto.randomUUID(), other = "apool-" + crypto.randomUUID();
  const listener = "listener-" + crypto.randomUUID();
  await db.prepare("INSERT INTO workspaces (id,name,created_at) VALUES (?, ?, unixepoch())").bind(workspace, workspace).run();
  for (const id of [pool, other]) await db.prepare("INSERT INTO listener_pools VALUES (?,?,'default',unixepoch())").bind(id, id).run();
  await db.prepare("INSERT INTO private_listeners (id,namespace,fingerprint,public_key,expires_at) VALUES (?,'default',?,'key',unixepoch()+300)").bind(listener, listener).run();
  await db.prepare("INSERT INTO listener_names VALUES (?,?,?)").bind(listener, pool, listener).run();
  await db.prepare("INSERT INTO workspace_pool_assignments VALUES (?,?,0)").bind(workspace, pool).run();
  await db.prepare("INSERT INTO managed_runs (id,workspace_id,actor,status,runner_policy,created_at,updated_at) VALUES (?,?,'actor','queued','private',unixepoch(),unixepoch())").bind(run, workspace).run();
  const claim = async () => (await (await fetch(origin + "/claim/" + listener, { headers: { "x-primary-opt-in": "true" } })).json()).id;
  assert.equal(await claim(), null);
  await db.prepare("INSERT INTO workspace_private_runner_opt_ins VALUES (?,?,unixepoch())").bind(workspace, other).run();
  assert.equal(await claim(), null);
  await db.prepare("INSERT INTO workspace_private_runner_opt_ins VALUES (?,?,unixepoch())").bind(workspace, pool).run();
  await db.prepare("DELETE FROM workspace_pool_assignments WHERE workspace_id=? AND pool_id=?").bind(workspace, pool).run();
  assert.equal(await claim(), null);
  await db.prepare("INSERT INTO workspace_pool_assignments VALUES (?,?,0)").bind(workspace, pool).run();
  assert.equal(await claim(), run);
});

test("hosted-only admission refuses a workspace restricted to private pools", async () => {
  const workspace = "ws-" + crypto.randomUUID(), pool = "apool-" + crypto.randomUUID();
  await db.prepare("INSERT INTO workspaces (id,name,created_at) VALUES (?, 'hosted-ineligible', unixepoch())").bind(workspace).run();
  await db.prepare("INSERT INTO listener_pools VALUES (?, 'hosted-ineligible-pool', 'default', unixepoch())").bind(pool).run();
  await db.prepare("INSERT INTO workspace_pool_assignments VALUES (?,?,0)").bind(workspace, pool).run();
  const admit = policy => fetch(origin + "/native-run/" + workspace, { method: "POST",
    body: JSON.stringify({ configuration: 'output "test" { value = 1 }', "runner-policy": policy }) });
  assert.equal((await admit("hosted")).status, 409);
  assert.equal((await admit("either")).status, 201);
});

test("pool assignment replacement commits only with the guarded workspace update", async () => {
  const workspace = "ws-" + crypto.randomUUID();
  const pools = ["apool-" + crypto.randomUUID(), "apool-" + crypto.randomUUID()];
  await db.prepare("INSERT INTO workspaces (id,name,created_at) VALUES (?, 'pool-update', unixepoch())").bind(workspace).run();
  for (let i = 0; i < pools.length; i++) {
    await db.prepare("INSERT INTO listener_pools VALUES (?,?, 'default', unixepoch())").bind(pools[i], "update-pool-" + i).run();
  }
  const endpoint = origin + "/workspace-pools/" + workspace;
  const update = (ids, permitted) => fetch(endpoint, { method: "PATCH", body: JSON.stringify({ "agent-pool-ids": ids, permitted }) });
  assert.equal((await (await update([pools[0]], true)).json()).updated, true);
  assert.equal((await (await update([pools[1]], false)).json()).updated, false);
  assert.deepEqual(await (await fetch(endpoint)).json(), [pools[0]]);
  assert.equal((await update(["apool-" + crypto.randomUUID()], true)).status, 422);
  assert.deepEqual(await (await fetch(endpoint)).json(), [pools[0]]);
  assert.equal((await update([pools[1], pools[1]], true)).status, 422);
  assert.equal((await (await update([pools[1], pools[0]], true)).json()).updated, true);
  assert.deepEqual(await (await fetch(endpoint)).json(), [pools[1], pools[0]]);
});

test("workspace creation and cached lists preserve ordered pool assignments", async () => {
  const workspace = "ws-" + crypto.randomUUID();
  const other = "ws-" + crypto.randomUUID();
  const pool = "apool-" + crypto.randomUUID();
  await db.prepare("INSERT INTO listener_pools VALUES (?, 'creation-pool', 'default', unixepoch())").bind(pool).run();
  const create = (id, name, ids) => fetch(origin + "/workspace-create", { method: "POST",
    body: JSON.stringify({ id, name, "agent-pool-ids": ids }) });
  assert.equal((await (await create(workspace, "pool-creation", [pool])).json()).created, true);
  const first = await (await fetch(origin + "/pool-list")).json();
  assert.deepEqual(JSON.parse(first.rows.find(row => row.id === workspace).pool_ids_json), [pool]);
  assert.equal((await (await create(other, "pool-creation", [pool])).json()).created, false);
  assert.equal(await db.prepare("SELECT id FROM workspaces WHERE id=?").bind(other).first(), null);
  const update = await fetch(origin + "/workspace-pools/" + workspace, { method: "PATCH",
    body: JSON.stringify({ "agent-pool-ids": [], permitted: true }) });
  assert.equal((await update.json()).updated, true);
  const after = await (await fetch(origin + "/pool-list")).json();
  assert.deepEqual(JSON.parse(after.rows.find(row => row.id === workspace).pool_ids_json), []);
});

test("revoked workspace permission cannot change pool assignments", async () => {
  const workspace = "ws-" + crypto.randomUUID(), pool = "apool-" + crypto.randomUUID(), actor = "usr-" + crypto.randomUUID();
  await db.prepare("INSERT INTO workspaces (id,name,created_at) VALUES (?, 'pool-token-race', unixepoch())").bind(workspace).run();
  await db.prepare("INSERT INTO listener_pools VALUES (?, 'permission-pool', 'default', unixepoch())").bind(pool).run();
  await db.prepare("INSERT INTO identity_principals VALUES (?, 'fixture', ?, NULL)").bind(actor, actor).run();
  await db.prepare("INSERT INTO identity_grants VALUES (?, ?, 'workspace:write')").bind(actor, workspace).run();
  await db.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES ('pool-token', ?, unixepoch()+300)").bind(actor).run();
  const endpoint = origin + "/workspace-pools/" + workspace;
  const update = ids => fetch(endpoint, { method: "PATCH", body: JSON.stringify({ "agent-pool-ids": ids,
    permitted: true, principal: actor, token: "pool-token" }) });
  assert.equal((await (await update([pool])).json()).updated, true);
  await db.prepare("UPDATE identity_tokens SET revoked_at=unixepoch() WHERE token_hash='pool-token'").run();
  assert.equal((await (await update([])).json()).updated, false);
  assert.deepEqual(await (await fetch(endpoint)).json(), [pool]);
});

test("TFE run creation binds the configuration to the authorized workspace", async () => {
  const workspace = "ws-" + crypto.randomUUID();
  const other = "ws-" + crypto.randomUUID();
  const cv = "cv-" + crypto.randomUUID();
  for (const [id, name] of [[workspace, "cv-workspace"], [other, "foreign-workspace"]]) {
    await db.prepare("INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, unixepoch())").bind(id, name).run();
  }
  await db.prepare("INSERT INTO configuration_versions (id,workspace_id,actor,source,status,auto_queue_runs,speculative,grant_expires,created_at)" +
    " VALUES (?,?,'actor','tfe-api','pending',0,1,unixepoch()+300,unixepoch())").bind(cv, workspace).run();
  const create = (target, headers) => fetch(origin + "/api/tfe/v2/runs", { method: "POST", headers,
    body: JSON.stringify({ data: { type: "runs", attributes: {}, relationships: {
      workspace: { data: { id: target, type: "workspaces" } },
      "configuration-version": { data: { id: cv, type: "configuration-versions" } },
    } } }) });
  assert.equal((await create(workspace, { "x-workspace": workspace })).status, 403);
  assert.equal((await create(other, { "x-workspace": other, "x-can-write": "yes" })).status, 409);
  const response = await create(workspace, { "x-workspace": workspace, "x-can-write": "yes" });
  assert.equal(response.status, 201);
  const created = (await response.json()).data;
  assert.equal(created.type, "runs");
  assert.equal(created.attributes["plan-only"], true);
  assert.equal(created.relationships.workspace.data.id, workspace);
});

async function plannedRun(name) {
  const workspace = "ws-" + crypto.randomUUID(), run = "run-" + crypto.randomUUID();
  await db.prepare("INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, unixepoch())").bind(workspace, name).run();
  await db.prepare("INSERT INTO managed_runs (id,workspace_id,actor,status,created_at,updated_at) VALUES (?,?,'actor','queued',unixepoch(),unixepoch())")
    .bind(run, workspace).run();
  await db.prepare("UPDATE managed_runs SET status='planned', plan_digest=? WHERE id=?").bind("a".repeat(64), run).run();
  return { workspace, run };
}

test("approval checks workspace scope and state baseline against the stored plan", async () => {
  const { workspace, run } = await plannedRun("tfe-approval");
  const path = "/api/tfe/v2/runs/" + run;
  const headers = { "x-workspace": workspace };
  const read = await fetch(origin + path, { headers });
  assert.equal(read.status, 200);
  assert.equal((await read.json()).data.relationships.plan.data.id, "plan-" + run.slice(4));
  assert.equal((await fetch(origin + path, { headers: { "x-workspace": "other" } })).status, 404);
  const apply = () => fetch(origin + path + "/actions/apply", { method: "POST", headers: { ...headers, "x-can-write": "yes" }, body: "{}" });
  assert.equal((await fetch(origin + path + "/actions/apply", { method: "POST", headers, body: "{}" })).status, 403);
  await db.prepare("UPDATE workspaces SET latest_version='sv-changed' WHERE id=?").bind(workspace).run();
  assert.equal((await apply()).status, 409);
  await db.prepare("UPDATE workspaces SET latest_version=NULL WHERE id=?").bind(workspace).run();
  assert.equal((await apply()).status, 200);
  const after = await db.prepare("SELECT status, plan_digest FROM managed_runs WHERE id=?").bind(run).first();
  assert.equal(after.status, "apply_queued");
  assert.equal(after.plan_digest, "a".repeat(64));
  assert.equal((await apply()).status, 409);
});

test("finished speculative and unchanged plans cannot be confirmed", async () => {
  for (const [name, planOnly, changes] of [["speculative-plan", 1, 1], ["unchanged-plan", 0, 0]]) {
    const { workspace, run } = await plannedRun(name);
    const configuration = "cv-" + crypto.randomUUID();
    await db.prepare("INSERT INTO configuration_versions (id,workspace_id,actor,source,status,auto_queue_runs,speculative,grant_expires,created_at)" +
      " VALUES (?,?,'actor','tfe-api','pending',0,0,unixepoch()+300,unixepoch())").bind(configuration, workspace).run();
    await db.prepare("UPDATE managed_runs SET status='applied', configuration_version_id=?, plan_only=?, has_changes=? WHERE id=?")
      .bind(configuration, planOnly, changes, run).run();
    const headers = { "x-workspace": workspace, "x-can-write": "yes" };
    const response = await fetch(origin + "/api/tfe/v2/runs/" + run, { headers });
    const document = (await response.json()).data;
    assert.equal(document.attributes.status, "planned_and_finished");
    assert.equal(document.attributes.permissions["can-apply"], false);
    assert.equal(document.attributes.actions["is-confirmable"], false);
    const plan = await fetch(origin + "/api/tfe/v2/plans/plan-" + run.slice(4), { headers });
    assert.equal((await plan.json()).data.attributes["has-changes"], Boolean(changes));
    const apply = await fetch(origin + "/api/tfe/v2/applies/apply-" + run.slice(4), { headers });
    assert.equal((await apply.json()).data.attributes.status, "unreachable");
    assert.equal((await fetch(origin + "/api/tfe/v2/runs/" + run + "/actions/apply", { method: "POST", headers, body: "{}" })).status, 409);
  }
});

test("a saved plan can be discarded without acquiring the workspace slot", async () => {
  const workspace = "ws-" + crypto.randomUUID(), run = "run-" + crypto.randomUUID();
  await db.prepare("INSERT INTO workspaces (id,name,created_at) VALUES (?, 'saved-plan-discard', unixepoch())").bind(workspace).run();
  await db.prepare("INSERT INTO managed_runs (id,workspace_id,actor,status,save_plan,created_at,updated_at)" +
    " VALUES (?,?,'actor','queued',1,unixepoch(),unixepoch())").bind(run, workspace).run();
  await db.prepare("UPDATE managed_runs SET status='planned',plan_digest=? WHERE id=?").bind("a".repeat(64), run).run();
  const headers = { "x-workspace": workspace, "x-can-write": "yes" };
  const read = await fetch(origin + "/api/tfe/v2/runs/" + run, { headers });
  assert.equal((await read.json()).data.attributes["save-plan"], true);
  const response = await fetch(origin + "/api/tfe/v2/runs/" + run + "/actions/discard", { method: "POST", headers, body: "{}" });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.attributes.status, "discarded");
  assert.equal((await db.prepare("SELECT lock_owner FROM workspaces WHERE id=?").bind(workspace).first()).lock_owner, null);
});

test("grant revocation is checked atomically before discard", async () => {
  const { workspace, run } = await plannedRun("tfe-grant-race");
  const principal = "usr-" + crypto.randomUUID();
  await db.prepare("INSERT INTO identity_principals (id,provider,subject) VALUES (?, 'fixture', ?)")
    .bind(principal, principal).run();
  const discard = () => fetch(origin + "/api/tfe/v2/runs/" + run + "/actions/discard", {
    method: "POST", headers: { "x-workspace": workspace, "x-can-write": "yes", "x-principal": principal, "x-token-hash": "fixture-token" }, body: "{}",
  });
  assert.equal((await discard()).status, 409);
  await db.prepare("INSERT INTO identity_grants VALUES (?, ?, 'run:cancel')").bind(principal, workspace).run();
  assert.equal((await discard()).status, 409);
  await db.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES ('fixture-token',?,unixepoch()+300)")
    .bind(principal).run();
  assert.equal((await discard()).status, 200);
});

test("discard releases the lock and raw log grants are scoped", async () => {
  const { workspace, run } = await plannedRun("tfe-discard");
  const phasePath = "/api/tfe/v2/plans/plan-" + run.slice(4);
  const headers = { "x-workspace": workspace, "x-can-write": "yes" };
  const empty = await fetch(origin + phasePath, { headers });
  const emptyURL = (await empty.json()).data.attributes["log-read-url"];
  assert.equal(await (await fetch(emptyURL)).text(), "\x02\x03");
  const emptySlice = new URL(emptyURL);
  emptySlice.searchParams.set("limit", "1");
  assert.deepEqual(Buffer.from(await (await fetch(emptySlice)).arrayBuffer()), Buffer.from([2]));
  emptySlice.searchParams.set("offset", "1");
  assert.deepEqual(Buffer.from(await (await fetch(emptySlice)).arrayBuffer()), Buffer.from([3]));
  emptySlice.searchParams.set("offset", "2");
  assert.equal((await (await fetch(emptySlice)).arrayBuffer()).byteLength, 0);
  await db.prepare("UPDATE managed_runs SET status='planning' WHERE id=?").bind(run).run();
  assert.equal(await (await fetch(emptyURL)).text(), "");
  await db.prepare("UPDATE managed_runs SET status='planned' WHERE id=?").bind(run).run();
  const key = run + "/logs/plan/fixture";
  await artifacts.put(key, "fixture log");
  await db.prepare("INSERT INTO run_attempts (run_id, phase, nonce, owner, claimed_at, log_key) VALUES (?, 'plan', ?, 'test', unixepoch(), ?)")
    .bind(run, crypto.randomUUID(), key).run();
  const phase = await fetch(origin + phasePath, { headers });
  const url = (await phase.json()).data.attributes["log-read-url"];
  const log = await fetch(url);
  assert.equal(log.status, 200);
  assert.equal(await log.text(), "\x02fixture log\x03");
  const framed = Buffer.from("\x02fixture log\x03");
  for (const limit of [1, 2, 5, framed.length, framed.length + 1]) {
    let offset = 0;
    const chunks = [];
    while (offset < framed.length) {
      const slice = new URL(url);
      slice.searchParams.set("offset", String(offset));
      slice.searchParams.set("limit", String(limit));
      const bytes = Buffer.from(await (await fetch(slice)).arrayBuffer());
      assert.ok(bytes.length > 0 && bytes.length <= limit);
      chunks.push(bytes);
      offset += bytes.length;
    }
    assert.deepEqual(Buffer.concat(chunks), framed);
  }
  // go-tfe may close each response after one body read, including a lone STX.
  let offset = 0;
  const partialReads = [];
  while (offset < framed.length) {
    const slice = new URL(url);
    slice.searchParams.set("offset", String(offset));
    slice.searchParams.set("limit", "65536");
    const reader = (await fetch(slice)).body.getReader();
    const {value, done} = await reader.read();
    assert.equal(done, false);
    partialReads.push(Buffer.from(value));
    offset += value.length;
    await reader.cancel();
  }
  assert.deepEqual(Buffer.concat(partialReads), framed);
  const changed = new URL(url);
  changed.pathname = changed.pathname.replace(/~([A-Za-z0-9_-]{43})\/log$/, "~" + "x".repeat(43) + "/log");
  assert.equal((await fetch(changed)).status, 403);
  const expired = new URL(url);
  expired.pathname = expired.pathname.replace(/~\d{10}~/, "~1000000000~");
  assert.equal((await fetch(expired)).status, 403);
  const wrongPhase = new URL(url);
  wrongPhase.pathname = wrongPhase.pathname.replace("/plans/plan-", "/applies/apply-");
  assert.equal((await fetch(wrongPhase)).status, 403);
  const response = await fetch(origin + "/api/tfe/v2/runs/" + run + "/actions/discard", { method: "POST", headers, body: "{}" });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).data.attributes.status, "discarded");
  assert.equal((await db.prepare("SELECT lock_owner FROM workspaces WHERE id=?").bind(workspace).first()).lock_owner, null);
});

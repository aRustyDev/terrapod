import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {readFile,readdir} from 'node:fs/promises';
import {build} from 'esbuild';
const out=await build({entryPoints:['src/drift.ts'],bundle:true,platform:'node',format:'esm',write:false});
const {scheduleDrift,setDriftSettings,driftAttributes}=await import('data:text/javascript;base64,'+Buffer.from(out.outputFiles[0].text).toString('base64'));
async function fixture(){
 const db=new DatabaseSync(':memory:'); for(const n of (await readdir('migrations')).filter(n=>/^\d{4}_.+\.sql$/.test(n)).sort()) db.exec(await readFile('migrations/'+n,'utf8'));
 db.exec("INSERT INTO workspaces(id,name,created_at) VALUES('w','workspace',1); INSERT INTO state_versions(id,workspace_id,actor,fence,serial,lineage,md5,grant_expires,created_at,committed_at) VALUES('s','w','a',1,1,'l','m',1,1,1); UPDATE workspaces SET latest_version='s' WHERE id='w'; INSERT INTO configuration_versions(id,workspace_id,actor,source,status,auto_queue_runs,speculative,grant_expires,created_at) VALUES('cv','w','a','fixture','uploaded',0,0,0,1)");
 const DB={prepare(sql){return {async all(){return {results:db.prepare(sql).all()}},bind(...p){return {async first(){return db.prepare(sql).get(...p)??null},async all(){return {results:db.prepare(sql).all(...p)}},async run(){return db.prepare(sql).run(...p)}}}}},async batch(stmts){for(const s of stmts) await s.run()}}; return {db,env:{DB}};
}
test('tracked checks are claimed once, cancellation preserves results, actual apply clears',async()=>{
 const {db,env}=await fixture(); await setDriftSettings(env,'w',true,300);
 const resolve=async()=>({id:'cv',commit:'abc',branch:'main'}); await Promise.all([scheduleDrift(env,resolve),scheduleDrift(env,resolve)]);
 const run=db.prepare('SELECT * FROM managed_runs').get(); assert.equal(run.plan_only,1); assert.equal(run.runner_policy,'either'); assert.equal(db.prepare('SELECT count(*) n FROM drift_runs').get().n,1);
 db.prepare("UPDATE managed_runs SET status='applied',has_changes=1 WHERE id=?").run(run.id); assert.equal((await driftAttributes(env,'w'))['drift-status'],'drifted');
 db.exec('UPDATE workspace_drift SET next_check_at=0'); await scheduleDrift(env,resolve); const next=db.prepare("SELECT id FROM managed_runs WHERE status='queued'").get(); db.prepare("UPDATE managed_runs SET status='cancelled' WHERE id=?").run(next.id); assert.equal((await driftAttributes(env,'w'))['drift-status'],'drifted');
 db.exec("INSERT INTO managed_runs(id,workspace_id,actor,status,created_at,updated_at,plan_only) VALUES('apply','w','a','applying',1,1,0); UPDATE managed_runs SET status='applied' WHERE id='apply'"); assert.equal((await driftAttributes(env,'w'))['drift-status'],'no_drift'); db.close();
});
test('busy, missing state and missing applied source do not create runs',async()=>{
 const {db,env}=await fixture(); await setDriftSettings(env,'w',true,300); const resolve=async()=>({id:'cv',commit:null,branch:null});
 db.exec("UPDATE workspaces SET lock_owner='manual' WHERE id='w'"); await scheduleDrift(env,resolve);
 db.exec("UPDATE workspaces SET lock_owner=NULL,latest_version=NULL WHERE id='w'; UPDATE workspace_drift SET next_check_at=0"); await scheduleDrift(env,resolve);
 db.exec("UPDATE workspaces SET latest_version='s' WHERE id='w'; UPDATE workspace_drift SET next_check_at=0"); await scheduleDrift(env,async()=>null);
 assert.equal(db.prepare('SELECT count(*) n FROM managed_runs').get().n,0); db.close();
});
test('unlinked checks select the latest actual applied uploaded configuration',async()=>{
 const {db,env}=await fixture();
 db.exec("INSERT INTO managed_runs(id,workspace_id,actor,status,created_at,updated_at,plan_only,has_changes,configuration_version_id) VALUES('ordinary','w','a','applying',1,1,0,1,'cv'); UPDATE managed_runs SET status='applied' WHERE id='ordinary'");
 await setDriftSettings(env,'w',true,300); await scheduleDrift(env,async()=>null);
 const run=db.prepare("SELECT * FROM managed_runs WHERE actor='system:drift'").get(); assert.equal(run.configuration_version_id,'cv'); assert.equal(run.base_version,'s');
 db.prepare("UPDATE managed_runs SET status='failed' WHERE id=?").run(run.id); assert.equal((await driftAttributes(env,'w'))['drift-status'],'errored'); db.close();
});

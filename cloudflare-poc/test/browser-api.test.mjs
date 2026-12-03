import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';

const bundle = await build({entryPoints:['src/control.ts'], bundle:true, format:'esm', platform:'node', write:false});
const {handle} = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

test('browser runs select an uploaded workspace configuration and approve its reviewed plan', async () => {
  const sql = new DatabaseSync(':memory:');
  for (const file of (await readdir('migrations')).filter(x => /^\d{4}_.+\.sql$/.test(x)).sort()) sql.exec(await readFile('migrations/'+file,'utf8'));
  const ws='ws-'+randomUUID(), cv='cv-'+randomUUID(), speculative='cv-'+randomUUID();
  sql.prepare("INSERT INTO workspaces (id,name,execution_mode,created_at) VALUES (?, 'browser','remote',1)").run(ws);
  const insert=sql.prepare("INSERT INTO configuration_versions (id,workspace_id,actor,source,status,auto_queue_runs,speculative,grant_expires,object_key,size,created_at,uploaded_at) VALUES (?,?,'admin','tfe-api','uploaded',0,?,0,'archive',1,?,?)");
  insert.run(cv,ws,0,1,1); insert.run(speculative,ws,1,2,2);
  const DB={prepare(query){ const stmt=sql.prepare(query); return {bind(...values){return {async first(){return stmt.get(...values)??null},async run(){return stmt.run(...values)},async all(){return {results:stmt.all(...values)}}}}}},async batch(items){return Promise.all(items.map(x=>x.all()))}};
  const env={DB,ADMIN_TOKEN:'admin', UI_BROWSER_ENABLED:'true',GRANT_SIGNING_KEY:'x'.repeat(32), PUBLIC_URL:'https://fixture'};
  const call=(path,method='GET',payload)=>handle(new Request('https://fixture'+path,{method,headers:{authorization:'Bearer admin','content-type':'application/json'},body:payload===undefined?undefined:JSON.stringify(payload)}),env);
  const workspace = {data:{type:'workspaces',id:ws}};
  const runRequest = (attributes, relationships = {workspace}) => ({data:{type:'runs',attributes,relationships}});
  const other='ws-'+randomUUID();
  sql.prepare("INSERT INTO workspaces (id,name,execution_mode,created_at) VALUES (?, 'empty','remote',1)").run(other);
  await assert.rejects(call('/api/v1/runs','POST',{data:{type:'runs',relationships:{workspace:{data:{type:'workspaces',id:other}}}}}),{status:409});
  for (const attributes of [
    {'configure-after-apply':true}, {'is-configure':true}, {'vcs-ref':'feature'},
    {'is-destroy':true}, {'auto-apply':true}, {'is-drift-detection':true},
  ]) {
    await assert.rejects(call('/api/v1/runs','POST',runRequest(attributes)),{status:422});
  }
  await assert.rejects(call('/api/v1/runs','POST',runRequest({}, {
    workspace, 'configuration-version':{data:{type:'configuration-versions',id:speculative}},
  })),{status:422});
  assert.equal(sql.prepare('SELECT count(*) AS total FROM managed_runs').get().total,0);
  const preview = await call('/api/v1/runs','POST',runRequest({'plan-only':true}));
  assert.equal(preview.status,201);
  const previewRun = (await preview.json()).data;
  assert.equal(previewRun.attributes['plan-only'],true);
  sql.prepare("UPDATE managed_runs SET status='applied' WHERE id=?").run(previewRun.id);
  const created=await call('/api/v1/runs','POST',runRequest({'plan-only':false,'configure-after-apply':false}));
  assert.equal(created.status,201);
  const run=(await created.json()).data; assert.equal(sql.prepare('SELECT configuration_version_id FROM managed_runs WHERE id=?').get(run.id).configuration_version_id,cv);
  assert.equal(run.attributes['is-destroy'],false);
  assert.equal((await call('/api/v1/workspaces/'+ws+'/runs')).status,200);
  assert.equal((await call('/api/terrapod/v1/runs/'+run.id+'/plan')).status,200);
  sql.prepare("UPDATE managed_runs SET status='planned',plan_digest=?,has_changes=1 WHERE id=?").run('a'.repeat(64),run.id);
  sql.prepare("UPDATE workspaces SET lock_owner=? WHERE id=?").run('run:'+run.id,ws);
  sql.prepare("UPDATE workspaces SET state_diverged=1 WHERE id=?").run(ws);
  await assert.rejects(call('/api/v1/runs/'+run.id+'/actions/apply','POST'),{status:409});
  sql.prepare("UPDATE workspaces SET state_diverged=0 WHERE id=?").run(ws);
  const hostedBodylessPost = new Request('https://fixture/api/v1/runs/' + run.id + '/actions/apply', {
    method: 'POST', headers: { authorization: 'Bearer admin', 'content-length': '0' }, body: '',
  });
  assert.ok(hostedBodylessPost.body);
  assert.equal((await handle(hostedBodylessPost, env)).status, 200);
  assert.equal(sql.prepare('SELECT status FROM managed_runs WHERE id=?').get(run.id).status,'apply_queued');
  await assert.rejects(call('/api/v1/runs/'+run.id+'/actions/apply','POST'),{status:409});
  sql.close();
});

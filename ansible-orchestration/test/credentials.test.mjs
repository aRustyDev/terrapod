import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { test } from 'node:test';
import { worker } from './local-fixture.mjs';

test('scoped vault delivery checks capability, live lease, immutable pin and audit', async t => {
  const { db, mf } = await worker(t);
  await db.prepare('CREATE TABLE workspaces (id TEXT PRIMARY KEY, deleted_at INTEGER)').run();
  await db.prepare("INSERT INTO workspaces VALUES ('fixture-workspace', NULL)").run();
  await db.prepare('CREATE TABLE secret_versions (id TEXT PRIMARY KEY, workspace_id TEXT, name TEXT, created_at INTEGER, delivery TEXT, ciphertext_sha256 TEXT)').run();
  await db.prepare('CREATE TABLE secret_delivery_audit (workspace_id TEXT, run_id TEXT, phase TEXT, attempt_nonce TEXT, fence INTEGER, secret_version TEXT, delivery TEXT, ciphertext_sha256 TEXT, accessed_at INTEGER)').run();
  const document = 'encrypted document', digest = createHash('sha256').update(document).digest('hex');
  await db.prepare("INSERT INTO secret_versions VALUES ('v1','fixture-workspace','vault',0,'configure-credentials',?)").bind(digest).run();
  const node = { id:'node', kind:'job', name:'run', status:'running', job:{ pool:'fixture-pool', credentials:[{id:'v1',version:'v1',digest}] }, attempt:{id:'attempt',runner:'runner',claim:'claim',expiresAt:Date.now()+60000,sequence:0} };
  const launch = { id:'launch', workspace:'fixture-workspace', nodes:[node] };
  await db.prepare("INSERT INTO ansible_definitions VALUES ('t','fixture-workspace','job-templates',1,'{}',NULL)").run();
  await db.prepare("INSERT INTO ansible_launches (id,workspace,actor,target,created_at,status,revision,state,mutation) VALUES ('launch','fixture-workspace','user','t',0,'running',1,?,'m')").bind(JSON.stringify(launch)).run();
  await db.prepare("INSERT INTO ansible_claims VALUES ('runner','claim','attempt','launch','node')").run();
  const code = await build({ entryPoints:['src/credentials.ts'], bundle:true, platform:'node', format:'esm', write:false });
  const { credentialToken, deliverCredentials } = await import('data:text/javascript;base64,'+Buffer.from(code.outputFiles[0].text).toString('base64'));
  let stored = document, afterDecrypt = () => {}, payload = {ansible_vault_auth:{default:{password:'secret'}}};
  const env = { DB:db, ANSIBLE_CREDENTIAL_KEY:'a'.repeat(32), SECRET_DOCS:{get:async () => ({size:stored.length,text:async()=>stored,arrayBuffer:async()=>new TextEncoder().encode(stored).buffer})}, BROKER:{fetch:async()=>{ await afterDecrypt(); return Response.json(payload); }} };
  const token = await credentialToken(env,launch,node,{id:'runner',workspace:'fixture-workspace',pool:'fixture-pool'});
  const req = token => new Request('https://controller/internal/ansible/v1/attempts/attempt/credentials',{headers:{Authorization:'Bearer '+token}});
  await assert.rejects(deliverCredentials(env,req('x'.repeat(43)),'attempt'), e=>e.status===401);
  await assert.rejects(deliverCredentials(env,req(token),'other'), e=>e.status===401);
  for (const invalid of [{ansible_vault_auth:{}}, {ansible_vault_auth:{default:{password:''}}}, {ansible_vault_auth:{default:{password:'a\nb'}}}, {ansible_vault_auth:{default:{password:'a\rb'}}}, {ansible_vault_auth:{default:{password:'a\0b'}}}]) {
    payload = invalid; await assert.rejects(deliverCredentials(env,req(token),'attempt'), e=>e.status===503);
  }
  payload = {ansible_vault_auth:{default:{password:'secret'}}};
  stored = 'changed'; await assert.rejects(deliverCredentials(env,req(token),'attempt'), e=>e.status===503); stored = document;
  afterDecrypt = async () => { stored = 'changed'; };
  await assert.rejects(deliverCredentials(env,req(token),'attempt'), e=>e.status===503); stored = document;
  afterDecrypt = async () => { await db.prepare("UPDATE secret_versions SET ciphertext_sha256=? WHERE id='v1'").bind('0'.repeat(64)).run(); };
  await assert.rejects(deliverCredentials(env,req(token),'attempt'), e=>e.status===409);
  await db.prepare("UPDATE secret_versions SET ciphertext_sha256=? WHERE id='v1'").bind(digest).run();
  afterDecrypt = async () => { node.status='cancelling'; await db.prepare("UPDATE ansible_launches SET state=? WHERE id='launch'").bind(JSON.stringify(launch)).run(); };
  await assert.rejects(deliverCredentials(env,req(token),'attempt'), e=>e.status===409);
  node.status='running'; await db.prepare("UPDATE ansible_launches SET state=? WHERE id='launch'").bind(JSON.stringify(launch)).run();
  afterDecrypt = async () => { await db.prepare("UPDATE workspaces SET deleted_at=1 WHERE id='fixture-workspace'").run(); };
  await assert.rejects(deliverCredentials(env,req(token),'attempt'), e=>e.status===409);
  await db.prepare("UPDATE workspaces SET deleted_at=NULL WHERE id='fixture-workspace'").run();
  node.attempt.expiresAt=Date.now()-1; await db.prepare("UPDATE ansible_launches SET state=? WHERE id='launch'").bind(JSON.stringify(launch)).run();
  await assert.rejects(deliverCredentials(env,req(token),'attempt'), e=>e.status===409);
  node.attempt.expiresAt=Date.now()+60000; await db.prepare("UPDATE ansible_launches SET state=? WHERE id='launch'").bind(JSON.stringify(launch)).run(); afterDecrypt = () => {};
  const response = await deliverCredentials(env,req(token),'attempt'); assert.deepEqual(await response.json(),{ansible_vault_auth:{default:{password:'secret'}}});
  const audit = await db.prepare('SELECT * FROM secret_delivery_audit').all(); assert.equal(audit.results.length,1); assert.equal(audit.results[0].secret_version,'v1');
});

test('native fixture rejects credential references without the scoped resolver', async () => {
  const code = await build({ entryPoints:['src/native-artifacts.ts'], bundle:true, platform:'node', format:'esm', write:false });
  const { nativeResolver } = await import('data:text/javascript;base64,'+Buffer.from(code.outputFiles[0].text).toString('base64'));
  const resolve = nativeResolver({NATIVE_INPUTS:'{}'});
  await assert.rejects(resolve('user', { credentials:['fixture-credential'] }), e=>e.status===422);
});

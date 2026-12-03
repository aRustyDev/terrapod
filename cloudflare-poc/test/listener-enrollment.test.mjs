import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, sign, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const run = promisify(execFile);
const root = new URL("../", import.meta.url);
let directory, signer, miniflare, origin;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "listener-enrollment-"));
  const keyPath = join(directory, "ca.key"), certPath = join(directory, "ca.crt"), binary = join(directory, "listener-ca");
  const openssl = process.env.TP_OPENSSL_BIN ?? "/opt/homebrew/opt/openssl@3/bin/openssl";
  await run(openssl, ["genpkey", "-algorithm", "ED25519", "-out", keyPath]);
  await run(openssl, ["req", "-x509", "-new", "-key", keyPath, "-out", certPath, "-subj", "/CN=test-ca", "-days", "2",
    "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign"]);
  await run("go", ["build", "-o", binary, "."], { cwd: new URL("listener-ca/", root),
    env: { ...process.env, GOCACHE: join(directory, "go-cache") } });
  const socket = createServer();
  await new Promise((resolve, reject) => socket.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  signer = spawn(binary, [], { env: { ...process.env, LISTENER_CA_LISTEN: `127.0.0.1:${port}`,
    LISTENER_CA_CERT: await readFile(certPath, "utf8"), LISTENER_CA_KEY: await readFile(keyPath, "utf8") } });
  const caOrigin = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if ((await fetch(caOrigin + "/healthz").catch(() => null))?.status === 204) break;
    await delay(100);
  }
  const script = await build({ stdin: { resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
    contents: `import {joinListener,poolRoutes,revokeListener,reapListenerRenewalReceipts} from './listener-enrollment.ts';
import {listenerRoutes} from './listeners.ts';
import {runLease} from './runs.ts';
import worker from './index.ts';
export default {async fetch(request,env,ctx){try {const path=new URL(request.url).pathname;
if(path==='/scheduled'){await worker.scheduled({},env,ctx);return new Response(null,{status:204});}
if(path==='/verify-lease')return Response.json({id:(await runLease(request,env)).id});
if(path==='/reap-renewals') return Response.json({removed:await reapListenerRenewalReceipts(env,Number(request.headers.get('x-limit')||100))});
if(request.headers.get('x-revoke-after-auth')){const original=env.DB;const wrapped={prepare(sql){const stmt=original.prepare(sql);if(!sql.startsWith('INSERT INTO listener_nonces'))return stmt;return {bind(...args){const bound=stmt.bind(...args);return {async first(){const result=await bound.first();await original.prepare('UPDATE private_listeners SET revoked=1 WHERE id=?').bind(args[0]).run();return result;}}}}},batch:original.batch.bind(original)};env={...env,DB:wrapped};}
if(path.endsWith('/agent-pools/join')) return await joinListener(request,env);
if(path.includes('/agent-pools/')) return await poolRoutes(request,env,path);
if(path.endsWith('/agent-pools')) return await poolRoutes(request,env,path);
if(request.method==='DELETE') return await revokeListener(env,path.split('/').pop());
return await listenerRoutes(request,env,path);
}catch(error){return new Response(error.message,{status:error.status || 500})}}};` },
    bundle: true, format: "esm", platform: "node", target: "es2024", write: false, external: ["cloudflare:workers"] });
  const broker=await build({entryPoints:[fileURLToPath(new URL("../src/broker.ts",import.meta.url))],bundle:true,
    format:"esm",platform:"node",target:"es2024",write:false,external:["cloudflare:workers"]});
  miniflare = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: "test", modules: [
    { type: "ESModule", path: "test.mjs", contents: script.outputFiles[0].text }],
    compatibilityDate: "2026-11-18", compatibilityFlags: ["nodejs_compat"], d1Databases: { DB: "db" }, bindings:{RUNNER_TOKEN:"b".repeat(64)},
    r2Buckets:{STATE:"state",STAGING:"staging",ARTIFACTS:"artifacts",SECRET_DOCS:"secrets"},queueProducers:{OUTBOX:"outbox"},
    serviceBindings: { LISTENER_CA: request => fetch(caOrigin + new URL(request.url).pathname, request), BROKER:"broker" },
  },{name:"broker",modules:[{type:"ESModule",path:"broker.mjs",contents:broker.outputFiles[0].text}],
    compatibilityDate:"2026-11-18",compatibilityFlags:["nodejs_compat"],bindings:{ENCRYPTION_ROOT:randomBytes(32).toString("hex")}}] }));
  origin = (await miniflare.ready).origin;
  const db = await miniflare.getD1Database("DB");
  for (const file of (await readdir(new URL("../migrations/",import.meta.url))).filter(name=>name.endsWith(".sql")).sort()) {
    const schema = await readFile(new URL("../migrations/" + file, import.meta.url), "utf8");
    for (const statement of schema.replace(/^--.*$/gm, "").trim().split(/\n(?=CREATE|ALTER|DROP)/)) await db.prepare(statement.trim()).run();
  }
});

async function enrolledFixture(name) {
  const base="/api/terrapod/v1/agent-pools";
  const pool=(await (await call(base,"POST",{data:{attributes:{name,namespace:"test"}}})).json()).data.id;
  const token=(await (await call(base+"/"+pool+"/tokens","POST",{data:{attributes:{"max-uses":1}}})).json()).data.attributes.token;
  const credentials=(await (await call(base+"/join","POST",{join_token:token,name})).json()).data;
  return {pool,credentials,id:"listener-"+credentials.listener_id};
}

test("revocation between authentication and claim blocks assigned and unassigned work",{timeout:120000},async()=>{
  const db=await miniflare.getD1Database("DB");
  for(const assigned of [false,true]){
    const f=await enrolledFixture("claim-"+crypto.randomUUID()), ws="ws-"+crypto.randomUUID(),run="run-"+crypto.randomUUID();
    await db.prepare("INSERT INTO workspaces(id,name,created_at) VALUES(?,?,unixepoch())").bind(ws,"claim-ws-"+crypto.randomUUID()).run();
    if(assigned)await db.prepare("INSERT INTO workspace_pool_assignments VALUES(?,?,0)").bind(ws,f.pool).run();
    await db.prepare("INSERT INTO managed_runs(id,workspace_id,actor,status,runner_policy,created_at,updated_at) VALUES(?,?,'test','queued','private',unixepoch(),unixepoch())").bind(run,ws).run();
    const path="/api/terrapod/v1/listeners/"+f.id+"/runs/next";
    const response=await call(path,"GET",undefined,{...proof(f.credentials,"GET",path),"x-revoke-after-auth":"yes"});
    assert.equal(response.status,204);
    const status=await db.prepare("SELECT status,lease_nonce FROM managed_runs WHERE id=?").bind(run).first();
    assert.deepEqual(status,{status:"queued",lease_nonce:null});
    assert.equal((await db.prepare("SELECT count(*) AS n FROM run_attempts WHERE run_id=?").bind(run).first()).n,0);
  }
});

test("revocation between authentication and listener mutations rejects writes and token mint",{timeout:120000},async()=>{
  const db=await miniflare.getD1Database("DB");
  for(const operation of ["heartbeat","runner-token","job-launched","errored"]){
    const f=await enrolledFixture("mut-"+crypto.randomUUID()),ws="ws-"+crypto.randomUUID(),run="run-"+crypto.randomUUID(),nonce=crypto.randomUUID();
    await db.prepare("INSERT INTO workspaces(id,name,created_at) VALUES(?,?,unixepoch())").bind(ws,"mut-ws-"+crypto.randomUUID()).run();
    await db.prepare("INSERT INTO managed_runs(id,workspace_id,actor,status,runner_policy,created_at,updated_at) VALUES(?,?,'test','queued','private',unixepoch(),unixepoch())").bind(run,ws).run();
    await db.prepare("UPDATE managed_runs SET status='planning',lease_owner=?,lease_nonce=?,lease_hash='test-hash',lease_expires=unixepoch()+300 WHERE id=?").bind(f.id,nonce,run).run();
    const job="tprun-"+createHash("sha256").update(run.slice(4)).digest("hex").slice(0,16)+"-plan";
    const action=operation==="heartbeat"?"heartbeat":`runs/${run}`+(operation==="errored"?"":"/"+operation);
    const path="/api/terrapod/v1/listeners/"+f.id+"/"+action,method=operation==="errored"?"PATCH":"POST";
    const body=operation==="heartbeat"?{capacity:1,active_runs:0}:operation==="runner-token"?{phase:"plan"}:operation==="job-launched"?{job_name:job,job_namespace:"test"}:{status:"errored"};
    const response=await call(path,method,body,{...proof(f.credentials,method,path),"x-revoke-after-auth":"yes"});
    assert.equal(response.status,operation==="heartbeat"?401:409,operation);
    const runRow=await db.prepare("SELECT status,job_name FROM managed_runs WHERE id=?").bind(run).first();
    assert.deepEqual(runRow,{status:"planning",job_name:null});
    assert.equal((await db.prepare("SELECT heartbeat_at FROM private_listeners WHERE id=?").bind(f.id).first()).heartbeat_at,null);
  }
});

test("revoking an active listener fences attempts and makes applying work divergent",{timeout:120000},async()=>{
  const db=await miniflare.getD1Database("DB"), f=await enrolledFixture("active-"+crypto.randomUUID());
  const runs=[];
  for(const status of ["planning","applying"]){const ws="ws-"+crypto.randomUUID(),run="run-"+crypto.randomUUID(),nonce=crypto.randomUUID(),token="runlease."+crypto.randomUUID()+crypto.randomUUID();runs.push({ws,run,status,token});
    await db.prepare("INSERT INTO workspaces(id,name,created_at) VALUES(?,?,unixepoch())").bind(ws,"active-ws-"+crypto.randomUUID()).run();
    await db.prepare("INSERT INTO managed_runs(id,workspace_id,actor,status,runner_policy,created_at,updated_at) VALUES(?,?,'test','queued','private',unixepoch(),unixepoch())").bind(run,ws).run();
    await db.prepare("UPDATE managed_runs SET status=?,lease_owner=?,lease_nonce=?,lease_hash=?,lease_expires=unixepoch()+300 WHERE id=?").bind(status,f.id,nonce,createHash("sha256").update(token).digest("hex"),run).run();
    assert.equal((await call("/verify-lease","GET",undefined,{authorization:"Bearer "+token})).status,200);}
  assert.equal((await call("/admin/listeners/"+f.id,"DELETE")).status,204);
  for(const item of runs){const row=await db.prepare("SELECT status,lease_hash,lease_nonce FROM managed_runs WHERE id=?").bind(item.run).first();
    assert.equal(row.status,item.status==="applying"?"state_diverged":"failed");assert.equal(row.lease_hash,null);assert.equal(row.lease_nonce,null);
    const workspace=await db.prepare("SELECT state_diverged FROM workspaces WHERE id=?").bind(item.ws).first();assert.equal(workspace.state_diverged,item.status==="applying"?1:0);
    const attempt=await db.prepare("SELECT artifact_token_hash,artifact_token_expires FROM run_attempts WHERE run_id=?").bind(item.run).first();assert.equal(attempt.artifact_token_hash,null);assert.equal(attempt.artifact_token_expires,null);
    assert.equal((await call("/verify-lease","GET",undefined,{authorization:"Bearer "+item.token})).status,401);}
});

test("scheduled control cleanup removes invalid renewal receipts and preserves live replay",async()=>{
  const db=await miniflare.getD1Database("DB"),id="listener-"+crypto.randomUUID(),old="old-"+crypto.randomUUID(),fresh="new-"+crypto.randomUUID();
  await db.prepare("INSERT INTO private_listeners(id,namespace,fingerprint,public_key,expires_at) VALUES(?,'test',?,'key',unixepoch()+300)").bind(id,fresh).run();
  await db.prepare("INSERT INTO listener_certificates VALUES(?,?, 'key',unixepoch()+300)").bind(old,id).run();
  await db.prepare("INSERT INTO listener_renewal_receipts VALUES(?,?,?,?,?,?,unixepoch()+300)").bind(id,old,fresh,"upl-"+crypto.randomUUID(),"wrapped","ciphertext").run();
  await db.prepare("INSERT INTO listener_renewal_receipts VALUES(?,?,?,?,?,?,0)").bind(id,"expired","old-new","upl-"+crypto.randomUUID(),"wrapped","ciphertext").run();
  const response=await call("/scheduled","POST");assert.equal(response.status,204,await response.text());
  const rows=await db.prepare("SELECT old_fingerprint FROM listener_renewal_receipts WHERE listener_id=?").bind(id).all();
  assert.deepEqual(rows.results,[{old_fingerprint:old}]);
});

test("re-enrollment after revocation never resurrects an old listener certificate",{timeout:120000},async()=>{
  const name="rejoin-"+crypto.randomUUID(), f=await enrolledFixture(name), base="/api/terrapod/v1/agent-pools";
  assert.equal((await call("/admin/listeners/"+f.id,"DELETE")).status,204);
  const token=(await (await call(base+"/"+f.pool+"/tokens","POST",{data:{attributes:{"max-uses":1}}})).json()).data.attributes.token;
  const response=await call(base+"/join","POST",{join_token:token,name});assert.equal(response.status,201);
  const replacement=(await response.json()).data;
  const path="/api/terrapod/v1/listeners/"+f.id+"/heartbeat", payload={capacity:1,active_runs:0};
  assert.equal((await call(path,"POST",payload,proof(f.credentials,"POST",path))).status,401);
  assert.equal((await call(path,"POST",payload,proof(replacement,"POST",path))).status,204);
});

after(async () => {
  await miniflare?.dispose();
  signer?.kill();
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function call(path, method, input, headers = {}) {
  return fetch(origin + path, { method, headers: { "content-type": "application/json", ...headers },
    body: input === undefined ? undefined : JSON.stringify(input) });
}
function proof(credentials, method, path, nonce = randomBytes(24).toString("base64url")) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const fingerprint = createHash("sha256").update(new X509Certificate(credentials.certificate).raw).digest("hex");
  const message = Buffer.from(["v1", method, path, timestamp, nonce].join("\n"));
  return { "x-terrapod-client-cert-fingerprint": fingerprint, "x-terrapod-listener-timestamp": timestamp,
    "x-terrapod-listener-nonce": nonce, "x-terrapod-listener-signature": sign(null, message, credentials.private_key).toString("base64") };
}

test("join token race, renewal, nonce replay and revocation", { timeout: 120000 }, async () => {
  const base = "/api/terrapod/v1/agent-pools";
  const poolResponse = await call(base, "POST", { data: { attributes: { name: "test-pool", namespace: "test" } } });
  assert.equal(poolResponse.status, 201);
  const pool = (await poolResponse.json()).data.id;
  const tokenResponse = await call(base + "/" + pool + "/tokens", "POST", { data: { attributes: { "max-uses": 1 } } });
  assert.equal(tokenResponse.status, 201);
  const token = (await tokenResponse.json()).data.attributes.token;
  const results = await Promise.all(["first", "second"].map(name => call(base + "/join", "POST", { join_token: token, name })));
  assert.deepEqual(results.map(r => r.status).sort(), [201, 401],
    JSON.stringify(await Promise.all(results.map(r => r.status === 201 ? "created" : r.clone().text()))));
  const credentials = (await results.find(r => r.status === 201).json()).data;
  const listener = "listener-" + credentials.listener_id;
  const heartbeat = "/api/terrapod/v1/listeners/" + listener + "/heartbeat";
  const headers = proof(credentials, "POST", heartbeat);
  assert.equal((await call(heartbeat, "POST", { capacity: 1, active_runs: 0 }, headers)).status, 204);
  assert.equal((await call(heartbeat, "POST", { capacity: 1, active_runs: 0 }, headers)).status, 401);
  const restoredHeaders = proof(credentials, "POST", heartbeat);
  delete restoredHeaders["x-terrapod-client-cert-fingerprint"];
  restoredHeaders["x-terrapod-client-cert"] = Buffer.from(credentials.certificate).toString("base64");
  assert.equal((await call(heartbeat, "POST", { capacity: 1, active_runs: 0 }, restoredHeaders)).status, 204,
    "a listener resumed from its Kubernetes Secret can authenticate using its PEM certificate");
  const stale = proof(credentials, "POST", heartbeat);
  stale["x-terrapod-listener-timestamp"] = "1000000000";
  assert.equal((await call(heartbeat, "POST", { capacity: 1, active_runs: 0 }, stale)).status, 401);
  const renew = "/api/terrapod/v1/listeners/" + listener + "/renew";
  const renewal = await Promise.all([0, 1].map(() => call(renew, "POST", {}, proof(credentials, "POST", renew))));
  assert.deepEqual(renewal.map(r => r.status).sort(), [200, 200],JSON.stringify(await Promise.all(renewal.map(r=>r.status===200?"ok":r.clone().text()))));
  const [renewed,concurrent] = await Promise.all(renewal.map(async r=>(await r.json()).data));
  assert.deepEqual(renewed,concurrent,"concurrent calls must replay the committed credentials");
  assert.equal((await call(heartbeat, "POST", { capacity: 1, active_runs: 0 }, proof(renewed, "POST", heartbeat))).status, 204);
  assert.equal((await call(heartbeat, "POST", { capacity: 1, active_runs: 0 }, proof(credentials, "POST", heartbeat))).status, 204);
  // A lost response replays the exact committed credential, not a new one.
  const retry=await call(renew,"POST",{},proof(credentials,"POST",renew));
  assert.equal(retry.status,200);assert.deepEqual((await retry.json()).data,renewed);
  const db=await miniflare.getD1Database("DB");
  const stored=await db.prepare("SELECT encrypted_credentials,wrapped_key FROM listener_renewal_receipts WHERE listener_id=?").bind(listener).first();
  assert.ok(stored.encrypted_credentials&&!stored.encrypted_credentials.includes(renewed.private_key));
  assert.equal((await (await call("/reap-renewals","POST")).json()).removed,0,"a live replay receipt is retained");
  await db.prepare("UPDATE listener_renewal_receipts SET encrypted_credentials=? WHERE listener_id=?").bind("invalid",listener).run();
  assert.equal((await call(renew,"POST",{},proof(credentials,"POST",renew))).status,503,"tampered ciphertext fails closed");
  await db.prepare("UPDATE listener_renewal_receipts SET encrypted_credentials=?,expires_at=0 WHERE listener_id=?").bind(stored.encrypted_credentials,listener).run();
  assert.equal((await call(renew,"POST",{},proof(credentials,"POST",renew))).status,409,"expired receipt cannot be replayed");
  assert.equal((await (await call("/reap-renewals","POST")).json()).removed,1,"expired receipt is reaped");
  const next=await call(renew,"POST",{},proof(renewed,"POST",renew));assert.equal(next.status,200);
  assert.equal((await call(renew,"POST",{},proof(credentials,"POST",renew))).status,409,"historical credentials cannot replay a superseded rotation");
  for(let i=0;i<2;i++) await db.prepare("INSERT INTO listener_renewal_receipts VALUES(?,?,?,?,?,?,0)")
    .bind(listener,"stale-"+i,"superseded-"+i,"upl-"+crypto.randomUUID(),"wrapped","encrypted").run();
  assert.equal((await (await call("/reap-renewals","POST",undefined,{"x-limit":"1"})).json()).removed,1);
  assert.equal((await (await call("/reap-renewals","POST",undefined,{"x-limit":"1"})).json()).removed,1);
  assert.equal((await (await call("/reap-renewals","POST",undefined,{"x-limit":"1"})).json()).removed,0,"bounded cleanup retains a current replay receipt");
  const nextCredentials=(await next.json()).data;
  assert.equal((await call(renew,"POST",{},proof(nextCredentials,"POST",renew))).status,200);
  assert.equal((await (await call("/reap-renewals","POST")).json()).removed,1,"a superseded receipt is reaped");
  assert.equal((await call(renew,"POST",{},proof(renewed,"POST",renew))).status,409);
  assert.equal((await call("/admin/listeners/" + listener, "DELETE")).status, 204);
  assert.equal((await (await call("/reap-renewals","POST")).json()).removed,1,"revoked receipt is reaped");
  assert.equal((await call(heartbeat, "POST", { capacity: 1, active_runs: 0 }, proof(renewed, "POST", heartbeat))).status, 401);
  assert.equal((await call(renew,"POST",{},proof(renewed,"POST",renew))).status,401,"revoked listeners cannot replay renewal receipts");
});

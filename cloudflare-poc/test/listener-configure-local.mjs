import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile, writeFile, chmod, readdir } from 'node:fs/promises';
import { createServer } from 'node:https';
import { createServer as tcpServer, isIP } from 'node:net';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
const exec=promisify(execFile), root=new URL('../',import.meta.url), secret=()=>randomBytes(32).toString('hex');
const dir=resolve(process.argv[2]??''), host=process.env.TP_LISTENER_FIXTURE_HOST, namespace=process.env.TP_LISTENER_FIXTURE_NAMESPACE;
assert.ok(process.argv[2] && isIP(host)===4 && host!=='0.0.0.0' && namespace && process.env.TP_SOPS_BIN);
await chmod(dir,0o700);
const admin=secret(), children=[];
const openssl=process.env.TP_OPENSSL_BIN??'openssl'; let pool,server,stage='initialization';
async function port(){const s=tcpServer();s.listen(0,'127.0.0.1');await once(s,'listening');const p=s.address().port;await new Promise(r=>s.close(r));return p;}
async function command(name,args,opts={}){try{return await exec(name,args,{...opts,timeout:120000,maxBuffer:1048576});}catch{throw Error('Fixture command failed');}}
async function bundle(path){const r=await build({entryPoints:[new URL(path,root).pathname],bundle:true,format:'esm',target:'es2024',platform:'node',write:false,external:['cloudflare:workers']});return r.outputFiles[0].text;}
async function start(bin,env,url){const c=spawn(bin,[],{env:{...process.env,...env},stdio:'ignore'});children.push(c);for(let i=0;i<100;i++){if((await fetch(url).catch(()=>null))?.status===204)return;if(c.exitCode!==null)break;await sleep(100);}throw Error('Fixture service unavailable');}
async function api(origin,path,status,body){const r=await fetch(origin+path,{method:body===undefined?'GET':'POST',headers:{authorization:'Bearer '+admin,...(body===undefined?{}:{'content-type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});assert.equal(r.status,status,'Fixture API status mismatch');return r.json();}
async function wait(fn,timeout=180000){const end=Date.now()+timeout;while(Date.now()<end){const x=await fn();if(x)return x;await sleep(500);}throw Error('Fixture observation timed out');}
try {
 stage='certificates';
 const caKey=join(dir,'listener-ca.key'),caCert=join(dir,'listener-ca.pem'),tlsKey=join(dir,'tls.key'),tlsCert=join(dir,'tls.pem');
 await command(openssl,['genpkey','-algorithm','ED25519','-out',caKey]);
 await command(openssl,['req','-new','-x509','-key',caKey,'-out',caCert,'-days','1','-subj','/CN=fixture-listener-ca','-addext','basicConstraints=critical,CA:TRUE','-addext','keyUsage=critical,keyCertSign,cRLSign']);
 await command(openssl,['req','-x509','-newkey','rsa:2048','-nodes','-keyout',tlsKey,'-out',tlsCert,'-days','1','-subj','/CN=fixture-control','-addext',`subjectAltName=IP:${host}`]);
 await chmod(caKey,0o600);await chmod(tlsKey,0o600);
 stage='services';
 const caPort=await port(),sopsPort=await port(),caBin=join(dir,'listener-ca'),sopsBin=join(dir,'sops-helper');
 await command('go',['build','-o',caBin,'.'],{cwd:new URL('listener-ca/',root)});await command('go',['build','-o',sopsBin,'.'],{cwd:new URL('broker/sops-helper/',root)});
 await start(caBin,{LISTENER_CA_LISTEN:`127.0.0.1:${caPort}`,LISTENER_CA_CERT:await readFile(caCert,'utf8'),LISTENER_CA_KEY:await readFile(caKey,'utf8')},`http://127.0.0.1:${caPort}/healthz`);
 await start(sopsBin,{SOPS_LISTEN:`127.0.0.1:${sopsPort}`,SOPS_BIN:process.env.TP_SOPS_BIN},`http://127.0.0.1:${sopsPort}/healthz`);
 stage='worker';
 const [controlScript,brokerScript]=await Promise.all([bundle('src/index.ts'),bundle('src/broker.ts')]);
 const service=p=>request=>fetch(`http://127.0.0.1:${p}`+new URL(request.url).pathname,{method:'POST',body:request.body,duplex:'half'});
 pool=new Miniflare(convertV4MiniflareOptions({host:'127.0.0.1',workers:[{name:'control',modules:[{type:'ESModule',path:'control.mjs',contents:controlScript}],compatibilityDate:'2026-11-18',compatibilityFlags:['nodejs_compat'],bindings:{ADMIN_TOKEN:admin,RUNNER_TOKEN:secret(),ANSIBLE_CONFIGURE_ENABLED:'true',CONFIGURE_POOL_LEASE_SECONDS:'45',GRANT_SIGNING_KEY:secret(),PUBLIC_URL:`https://${host}`,TRANSFER_URL:`https://${host}`},d1Databases:{DB:'control-db'},r2Buckets:{STATE:'state',STAGING:'staging',ARTIFACTS:'artifacts',SECRET_DOCS:'secret-docs'},serviceBindings:{BROKER:'broker',LISTENER_CA:service(caPort)},durableObjects:{STATE_EVENTS:{className:'StateEvents',useSQLite:true},WORKSPACE_LISTS:{className:'WorkspaceLists',useSQLite:true}},queueProducers:{OUTBOX:'state-outbox'},queueConsumers:{'state-outbox':{maxBatchTimeout:0}}},{name:'broker',modules:[{type:'ESModule',path:'broker.mjs',contents:brokerScript}],compatibilityDate:'2026-11-18',compatibilityFlags:['nodejs_compat'],bindings:{ENCRYPTION_ROOT:secret()},serviceBindings:{SOPS_NATIVE:service(sopsPort)}}]}));
 const origin=(await pool.ready).origin, db=await pool.getD1Database('DB');
 stage='migrations';
 for(const file of (await readdir(new URL('migrations/',root))).filter(x=>/^\d+.*\.sql$/.test(x)).sort()){const sql=await readFile(new URL('migrations/'+file,root),'utf8');for(const part of sql.replace(/^--.*$/gm,'').trim().split(/\n(?=CREATE|ALTER|DROP)/))if(part.trim())await db.prepare(part.trim()).run();}
 stage='https';
 server=createServer({key:await readFile(tlsKey),cert:await readFile(tlsCert)},async(req,res)=>{try{const upstream=await fetch(origin+req.url,{method:req.method,headers:{...Object.fromEntries(Object.entries(req.headers).filter(([k])=>k!=='host')),'accept-encoding':'identity'},...(['GET','HEAD'].includes(req.method)?{}:{body:Readable.toWeb(req),duplex:'half'}),redirect:'manual'});res.writeHead(upstream.status,Object.fromEntries(upstream.headers));if(upstream.body)Readable.fromWeb(upstream.body).pipe(res);else res.end();}catch{res.writeHead(502).end();}});
 server.listen(0,host);await once(server,'listening');const publicOrigin=`https://${host}:${server.address().port}`;
 stage='pool';
 const listenerPool=(await api(origin,'/api/v1/agent-pools',201,{data:{attributes:{name:'configure-fixture',namespace,'configure-only':true}}})).data;
 const token=(await api(origin,`/api/v1/agent-pools/${listenerPool.id}/tokens`,201,{data:{attributes:{'max-uses':1}}})).data.attributes.token;
 const tokenPath=join(dir,'join-token');await writeFile(tokenPath,token,{mode:0o600,flag:'wx'});
 await writeFile(join(dir,'ready.json'),JSON.stringify({origin:publicOrigin,caPath:tlsCert,joinTokenPath:tokenPath,pool:listenerPool.id}),{mode:0o600,flag:'wx'});
 stage='enrollment';
 const identity=await wait(()=>db.prepare('SELECT listener_id FROM listener_names WHERE pool_id=?').bind(listenerPool.id).first());
 stage='credentials';
 const recipient=(await api(origin,'/api/v1/secrets/recipient',200)).recipient;
 const canary=secret(), value={ansible_machine_auth:{fixture:{password:canary}}}, source=join(dir,'synthetic.json');
 await writeFile(source,JSON.stringify(value),{mode:0o600,flag:'wx'});
 const encrypted=(await command(process.env.TP_SOPS_BIN,['--encrypt','--age',recipient,source])).stdout;
 assert.ok(!encrypted.includes(canary),'Unencrypted fixture');
 async function setup(purpose){
  const ws=(await api(origin,'/api/tfe/v2/organizations/default/workspaces',201,{data:{attributes:{name:'configure-'+secret().slice(0,12),'execution-mode':'remote'}}})).data;
  const version=(await api(origin,`/api/v1/workspaces/${ws.id}/secret-versions`,201,{name:'fixture',delivery:'configure-credentials',document:encrypted})).data;
  const playbook=`- hosts: localhost\n  gather_facts: false\n  tasks:\n    - ansible.builtin.assert:\n        that: \"(ansible_password | hash('sha256')) == '${createHash('sha256').update(canary).digest('hex')}'\"\n      no_log: true\n`+(purpose==='positive'?`    - ansible.builtin.debug:\n        msg: '{{ ansible_password }}'\n`:`    - ansible.builtin.wait_for:\n        timeout: 90\n`);
  const inventory={all:{hosts:{localhost:{ansible_connection:'local',ansible_password:'${terrapod:fixture.password}'}}}};
  const run=(await api(origin,`/api/v1/workspaces/${ws.id}/configure-runs`,201,{'secret-version':version.id,playbook,inventory,execution:'private','agent-pool-id':listenerPool.id})).data;
  return {ws:ws.id,version:version.id,run:run.id,alias:'run-'+run.id.slice(4)};
 }
 async function row(x){return db.prepare('SELECT * FROM configure_runs WHERE id=?').bind(x.run).first();}
 async function audit(x){return (await db.prepare('SELECT * FROM secret_delivery_audit WHERE run_id=?').bind(x.run).all()).results;}
 async function job(x){const {stdout}=await command('kubectl',['-n',namespace,'get','jobs','-l','terrapod.io/run-id='+x.run.slice(4),'-o','json']);const items=JSON.parse(stdout).items;return items.length===1?items[0]:null;}
 async function lease(x){return wait(async()=>{const {stdout}=await command('kubectl',['-n',namespace,'get','secrets','-l','terrapod.io/run-id='+x.run.slice(4),'-o','json']);const items=JSON.parse(stdout).items.filter(i=>i.data?.token);if(items.length!==1)return null;const t=Buffer.from(items[0].data.token,'base64').toString();assert.ok(t.startsWith('configurelease.'+x.run+'.'));return t;});}
 async function probe(x,t,route){const response=await fetch(origin+`/internal/configure/runs/${x.run}/${route}`,{method:route==='complete'?'POST':'GET',headers:{authorization:'Bearer '+t,...(route==='complete'?{'content-type':'application/json'}:{})},...(route==='complete'?{body:JSON.stringify({status:'succeeded'})}:{})});const body=await response.text();assert.ok(!body.includes(canary)&&!body.includes(t),'Fixture credential in response');return response.status;}
 stage='positive';
 const positive=await setup('positive');
 const jobRecord=await wait(()=>job(positive));
 const complete=await wait(async()=>{const r=await row(positive);if(r?.status==='failed')throw Error('Configure job failed');return r?.status==='succeeded'&&r.job_name&&r;},180000);
 assert.equal(complete.listener_id,identity.listener_id,'D1 listener identity mismatch');
 assert.equal(complete.listener_pool_id,listenerPool.id,'D1 listener pool mismatch');
 assert.equal(complete.job_name,jobRecord.metadata.name,'D1 job identity mismatch');
 const podSucceeded=await wait(async()=>((await job(positive))?.status?.succeeded??0)===1);
 assert.ok(podSucceeded,'Kubernetes Job did not complete');
 const records=await audit(positive), version=await db.prepare('SELECT ciphertext_sha256 FROM secret_versions WHERE id=?').bind(positive.version).first();
 assert.equal(records.length,1);assert.equal(version.ciphertext_sha256,createHash('sha256').update(encrypted).digest('hex'),'Ciphertext digest mismatch');const record=records[0];
 for(const [key,expected] of Object.entries({workspace_id:positive.ws,run_id:positive.run,phase:'configure',attempt_nonce:complete.lease_nonce,fence:complete.fence,secret_version:positive.version,delivery:'configure-credentials',ciphertext_sha256:version.ciphertext_sha256}))assert.equal(record[key],expected,'Delivery identity mismatch');
 assert.ok(jobRecord.metadata.labels['terrapod.io/run-id']===positive.run.slice(4) && jobRecord.metadata.labels['terrapod.io/phase']==='configure','Job identity mismatch');
 for(const purpose of ['cancelled','expired']){
  stage=purpose;
  const x=await setup(purpose), token=await lease(x);await wait(()=>job(x));assert.equal(await probe(x,token,'liveness'),204,'Lease not live');
  if(purpose==='cancelled')await api(origin,`/api/v1/configure-runs/${x.run}/actions/cancel`,200,{});
  else await wait(async()=>{const r=await row(x);return r.lease_expires<=Math.floor(Date.now()/1000);},120000);
  const before=(await audit(x)).length;
  for(const route of ['config','secrets','liveness','complete'])assert.ok([401,403].includes(await probe(x,token,route)),'Inactive lease accepted');
  assert.equal((await audit(x)).length,before,'Inactive delivery recorded');
 }
 stage='logs';
 const listenerLog=(await command('kubectl',['-n',namespace,'logs','deployment/terrapod-listener'])).stdout;
 const jobLog=(await command('kubectl',['-n',namespace,'logs','job/'+jobRecord.metadata.name,'-c','runner'])).stdout;
 assert.ok(listenerLog.includes(jobRecord.metadata.name),'Listener logs do not identify the job');
 assert.ok(![listenerLog,jobLog,JSON.stringify(records)].some(data=>data.includes(canary)),'Fixture canary in logs or audit');
 const receipt={status:'passed',pool:listenerPool.id,listener:identity.listener_id,run:positive.run,job:jobRecord.metadata.name,
  secretVersion:positive.version,phase:'configure',deliveries:records.length,cancelledDenied:true,expiredDenied:true,canaryMatches:0};
 await writeFile(join(dir,'result.json'),JSON.stringify(receipt),{mode:0o600,flag:'wx'});
} catch {await writeFile(join(dir,'result.json'),JSON.stringify({status:'failed',stage}),{mode:0o600}).catch(()=>{});process.exitCode=1;}
finally {if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}for(const child of children)child.kill();await pool?.dispose();}

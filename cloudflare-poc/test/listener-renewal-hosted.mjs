import assert from "node:assert/strict";
import {execFile,spawn} from "node:child_process";
import {createHash,randomBytes,X509Certificate} from "node:crypto";
import {readFile,writeFile} from "node:fs/promises";
import {join,resolve} from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";
import {promisify} from "node:util";
import {confirmQualificationGateway} from "./qualification-gateway.mjs";

const exec=promisify(execFile), ns="terrapod-phase1-renewal", ttl=120;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export function renewalObserved(initial,current) {
  return initial.secretVersion!==current.secretVersion && initial.fingerprint!==current.secretFingerprint &&
    current.secretFingerprint===current.databaseFingerprint;
}
export function renewalOrigin(prefix,publicURL,transferURL,direct) {
  assert.match(prefix??"",/^terrapod-qual-[a-f0-9]{8,20}$/);
  const origin=new URL(publicURL),gateway=new URL(transferURL);
  assert.equal(origin.origin,`https://${prefix}.example.test`);assert.equal(gateway.origin,"https://upload-poc.example.test");
  return direct?origin.origin:gateway.origin;
}
export function renewedHeartbeatAfterOldExpiry(oldExpiry,current,serverTime,heartbeat,dbFingerprint) {
  return Number.isSafeInteger(serverTime) && Number.isSafeInteger(heartbeat) &&
    current.fingerprint===dbFingerprint && serverTime>Math.floor(oldExpiry/1000)+3 &&
    heartbeat>Math.floor(oldExpiry/1000)+3 && heartbeat>=serverTime-20;
}
export function renewalManifest(template,gateway,name) {
  assert.match(name,/^renewal-[a-f0-9]{10}$/);
  return template.replaceAll("terrapod-phase1",ns).replace("https://terrapod-scale.example.test",gateway)
    .replace(`image: ${ns}-listener:beta7`,"image: terrapod-phase1-listener:beta7")
    .replace(`value: ${ns}-runner`,"value: terrapod-phase1-runner")
    .replace("            - name: TERRAPOD_HEARTBEAT_INTERVAL",`            - name: TERRAPOD_LISTENER_NAME\n              value: "${name}"\n            - name: TERRAPOD_LISTENER_CERT_TTL_SECONDS\n              value: "${ttl}"\n            - name: TERRAPOD_HEARTBEAT_INTERVAL`);
}

async function main(){
  const [secretsPath,fixture]=process.argv.slice(2), prefix=process.env.TP_QUAL_PREFIX, db=process.env.TP_QUAL_DATABASE_ID;
  assert.match(prefix??"",/^terrapod-qual-[a-f0-9]{8,20}$/);assert.match(db??"",/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
  assert.ok(secretsPath&&fixture);
  const s=JSON.parse(await readFile(secretsPath,"utf8")), origin=new URL(s.PUBLIC_URL);
  const direct=process.env.TP_RENEWAL_DIRECT_ORIGIN==="true";
  const listenerOrigin=renewalOrigin(prefix,s.PUBLIC_URL,s.TRANSFER_URL,direct);
  const path=join(fixture,"automatic-renewal.json");
  await writeFile(path,JSON.stringify({status:"starting"}),{flag:"wx",mode:0o600});
  const base=["exec","-e","KUBECONFIG=/etc/kubernetes/admin.conf","terrapod-phase1-control-plane","kubectl"];
  async function kube(...args){try{return (await exec("docker",[...base,...args],{timeout:100_000,maxBuffer:1024*1024})).stdout;}catch{throw new Error("Renewal fixture Kubernetes operation failed");}}
  async function apply(object){
    const child=spawn("docker",["exec","-i","-e","KUBECONFIG=/etc/kubernetes/admin.conf","terrapod-phase1-control-plane","kubectl","apply","-f","-"],{stdio:["pipe","ignore","ignore"]});
    child.stdin.end(object); const code=await new Promise((resolve,reject)=>{child.once("error",reject);child.once("exit",resolve);});assert.equal(code,0,"Renewal fixture apply failed");
  }
  assert.equal((await kube("get","namespace",ns,"--ignore-not-found","-o","name")).trim(),"","Renewal namespace must be fresh");
  const request=(path,method="GET",body)=>fetch(new URL(path,origin),{method,headers:{authorization:"Bearer "+s.ADMIN_TOKEN,...(body?{"content-type":"application/json"}:{})},body:body?JSON.stringify(body):undefined,redirect:"error"});
  async function data(response,status){assert.equal(response.status,status,"Renewal API request failed");return (await response.json()).data;}
  const name="renewal-"+randomBytes(5).toString("hex");
  const pool=await data(await request("/api/terrapod/v1/agent-pools","POST",{data:{attributes:{name,namespace:ns}}}),201);
  await writeFile(path,JSON.stringify({status:"pool-created",pool:pool.id}),{mode:0o600});
  if (!direct) await confirmQualificationGateway(s.TRANSFER_URL,pool,s.QUALIFICATION_CHALLENGE_KEY);
  const token=await data(await request(`/api/terrapod/v1/agent-pools/${pool.id}/tokens`,"POST",{data:{attributes:{"max-uses":1}}}),201);
  await kube("create","namespace",ns);
  await apply(JSON.stringify({apiVersion:"v1",kind:"Secret",metadata:{name:"phase1-listener-join",namespace:ns},stringData:{token:token.attributes.token}}));
  const manifest=renewalManifest(await readFile(new URL("../deploy/kind/listener.yaml",import.meta.url),"utf8"),listenerOrigin,name);
  await apply(manifest);
  await kube("-n",ns,"rollout","status","deployment/terrapod-listener","--timeout=90s");
  async function secret(){const value=JSON.parse(await kube("-n",ns,"get","secret","phase1-listener-credentials","-o","json"));
    const id="listener-"+Buffer.from(value.data["listener-id"],"base64").toString();
    assert.equal("apool-"+Buffer.from(value.data["pool-id"],"base64").toString(),pool.id,"Listener joined the wrong pool");
    const fingerprint=createHash("sha256").update(new X509Certificate(Buffer.from(value.data["tls.crt"],"base64")).raw).digest("hex");
    const expiry=Date.parse(new X509Certificate(Buffer.from(value.data["tls.crt"],"base64")).validTo);
    assert.match(id,/^listener-[a-f0-9-]{36}$/);return {id,version:value.metadata.resourceVersion,fingerprint,expiry};}
  const initial=await secret();
  assert.ok(initial.expiry>Date.now()&&initial.expiry-Date.now()<=ttl*1000,"Signer does not issue the required short-lived certificate");
  const cf=fileURLToPath(new URL("../node_modules/.bin/cf",import.meta.url));
  async function row(){const sql=`SELECT unixepoch(), fingerprint, heartbeat_at FROM private_listeners WHERE id='${initial.id}' AND revoked=0`;
    let stdout;
    for(let attempt=0;attempt<3;attempt++){
      try {({stdout}=await exec(cf,["d1","raw",db,"--sql",sql],{timeout:20_000,maxBuffer:64*1024}));break;}
      catch(error){if(attempt===2)throw new Error("Isolated D1 observation failed after retries");await sleep(1000);}
    }
    const rows=JSON.parse(stdout)?.[0]?.results?.rows;assert.equal(rows?.length,1);return rows[0];}
  const first=await row();assert.equal(first[1],initial.fingerprint,"Initial Secret and D1 identity differ");
  await writeFile(path,JSON.stringify({status:"observing",pool:pool.id,listener:initial.id,initialFingerprint:initial.fingerprint,initialSecretVersion:initial.version,originalNotAfter:Math.floor(initial.expiry/1000)}),{mode:0o600});
  const deadline=Date.now()+180_000;
  let rotated;
  while(Date.now()<deadline){const current=await secret(), state=await row();
    if(renewalObserved({secretVersion:initial.version,fingerprint:initial.fingerprint},{secretVersion:current.version,secretFingerprint:current.fingerprint,databaseFingerprint:state[1]})) {rotated={secret:current,state};break;}
    await sleep(2000);
  }
  assert.ok(rotated,"Listener did not automatically renew and update the Secret");
  let fresh;
  while(Date.now()<deadline){const current=await secret(), state=await row();
    // Multiple valid renewals may occur before the original certificate expires.
    if(renewalObserved({secretVersion:initial.version,fingerprint:initial.fingerprint},{secretVersion:current.version,secretFingerprint:current.fingerprint,databaseFingerprint:state[1]}) && renewedHeartbeatAfterOldExpiry(initial.expiry,current,state[0],state[2],state[1])){fresh={state,secret:current};break;}
    await sleep(2000);
  }
  assert.ok(fresh,"Renewed listener did not heartbeat after the old certificate expired");
  await writeFile(path,JSON.stringify({status:"passed",pool:pool.id,listener:initial.id,initialFingerprint:initial.fingerprint,renewedFingerprint:fresh.secret.fingerprint,initialSecretVersion:initial.version,renewedSecretVersion:fresh.secret.version,originalNotAfter:Math.floor(initial.expiry/1000),observedAt:fresh.state[0],heartbeatAt:fresh.state[2]}),{mode:0o600});
  console.log(JSON.stringify({check:"unchanged-listener-automatic-renewal",pool:pool.id,listener:initial.id}));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main().catch(error=>{console.error("Automatic renewal fixture failed:",error.message);process.exitCode=1;});

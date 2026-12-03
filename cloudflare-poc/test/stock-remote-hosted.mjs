import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { confirmQualificationGateway } from "./qualification-gateway.mjs";
const exec=promisify(execFile);
const api="/api/tfe/v2";

// Keep credentials outside the configuration directory OpenTofu uploads.
export async function prepareRemoteWorkspace(root,hostname,name,token) {
  assert.match(hostname,/^terrapod-qual-[a-f0-9]{8,20}\.example\.test$/);
  assert.match(name,/^[a-z0-9-]+$/);
  const workdir=join(root,"configuration"), home=join(root,"home");
  await mkdir(workdir,{mode:0o700}); await mkdir(home,{mode:0o700});
  const cli=join(home,"cli.tfrc"), main=join(workdir,"main.tf");
  await writeFile(cli,`credentials ${JSON.stringify(hostname)} { token = ${JSON.stringify(token)} }\n`,{mode:0o600});
  await writeFile(main,["terraform {","  cloud {",`    hostname = ${JSON.stringify(hostname)}`,
    '    organization = "default"',`    workspaces { name = ${JSON.stringify(name)} }`,"  }","}",
    'resource "terraform_data" "proof" { input = "stock-remote-initial" }',""].join("\n"),{mode:0o600});
  return {workdir,home,cli,main};
}

export async function assertOpenTofuVersion(binary,home,runCommand=exec) {
  const {stdout}=await runCommand(binary,["version","-json"],{env:{PATH:process.env.PATH,HOME:home,CHECKPOINT_DISABLE:"1",TF_IN_AUTOMATION:"1"},timeout:30_000,maxBuffer:64*1024});
  assert.equal(JSON.parse(stdout).terraform_version,"1.12.4","Qualification requires the actual pinned OpenTofu 1.12.4 binary");
}

export function replaceFixture(source,from,to) {
  assert.equal(source.split(from).length,2,"Expected exactly one fixture value");
  return source.replace(from,to);
}

// Kubernetes readiness alone cannot establish which control plane received a
// heartbeat. Require a new receipt in the specifically designated isolated D1.
export async function waitForIsolatedListener({listener,database,run=exec,clock=Date.now,sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),timeout=90_000}) {
  assert.match(listener,/^listener-[a-f0-9-]{36}$/);
  assert.match(database,/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
  const cf=fileURLToPath(new URL("../node_modules/.bin/cf",import.meta.url));
  const heartbeat=async()=>{
    const sql=`SELECT unixepoch() AS now, heartbeat_at FROM private_listeners WHERE id = '${listener}' AND revoked = 0`;
    const {stdout}=await run(cf,["d1","raw",database,"--sql",sql],{timeout:10_000,maxBuffer:64*1024});
    const rows=JSON.parse(stdout)?.[0]?.results?.rows;
    assert.ok(Array.isArray(rows)&&rows.length===1,"Isolated listener receipt missing");
    const [now,stamp]=rows[0];
    assert.ok(Number.isSafeInteger(now)&&(stamp===null||Number.isSafeInteger(stamp)),"Invalid isolated heartbeat receipt");
    return {now,stamp};
  };
  await heartbeat(); // Check the intended listener and database before restart.
  const args=["exec","-e","KUBECONFIG=/etc/kubernetes/admin.conf","terrapod-phase1-control-plane","kubectl","-n","terrapod-phase1"];
  await run("docker",[...args,"rollout","restart","deployment/terrapod-listener"],{timeout:20_000,maxBuffer:64*1024});
  await run("docker",[...args,"rollout","status","deployment/terrapod-listener","--timeout=90s"],{timeout:100_000,maxBuffer:64*1024});
  const before=await heartbeat();
  const deadline=clock()+timeout;
  while(clock()<deadline){
    const next=await heartbeat();
    if(next.stamp!==null&&next.stamp>(before.stamp??0)&&next.stamp>before.now&&next.stamp>=next.now-30) return;
    await sleep(Math.min(2000,Math.max(0,deadline-clock())));
  }
  throw new Error("No fresh isolated listener heartbeat after restart");
}

async function main() {
  const [secretsPath,fixture]=process.argv.slice(2),prefix=process.env.TP_QUAL_PREFIX,tofu=process.env.TP_TOFU_BIN;
  assert.ok(secretsPath&&fixture&&tofu,"Supply isolated secrets, protected fixture directory, and TP_TOFU_BIN");
  assert.match(prefix??"",/^terrapod-qual-[a-f0-9]{8,20}$/);
  const secrets=JSON.parse(await readFile(secretsPath,"utf8")), origin=new URL(secrets.PUBLIC_URL), gateway=new URL(secrets.TRANSFER_URL);
  assert.equal(origin.origin,`https://${prefix}.example.test`);assert.equal(gateway.origin,"https://upload-poc.example.test");
  assert.ok(secrets.ADMIN_TOKEN);
  const versionHome=await mkdtemp(join(tmpdir(),"terrapod-stock-version-"));
  try {await assertOpenTofuVersion(tofu,versionHome);} finally {await rm(versionHome,{recursive:true,force:true});}
  const poolMode = process.env.TP_STOCK_REMOTE_POOL ?? "private";
  assert.ok(["private", "hosted"].includes(poolMode), "Invalid stock remote pool");
  if (poolMode === "hosted") assert.equal(process.env.TP_QUAL_PRIMARY_RUNNER, "true", "Hosted qualification requires private claim fencing");
  const listener=JSON.parse(await readFile(join(fixture,"listener.json"),"utf8"));
  assert.match(listener.pool??"",/^apool-[a-f0-9-]{36}$/);assert.match(listener.id??"",/^listener-[a-f0-9-]{36}$/);
  const request=(path,method="GET",payload)=>fetch(new URL(path,origin),{method,headers:{authorization:"Bearer "+secrets.ADMIN_TOKEN,
    ...(payload===undefined?{}:{"content-type":"application/json"})},body:payload===undefined?undefined:JSON.stringify(payload),redirect:"error"});
  async function data(response,status,label) {assert.equal(response.status,status,label+" failed");return (await response.json()).data;}
  const receiptPath=join(fixture,poolMode === "hosted" ? "stock-remote-hosted.json" : "stock-remote.json");
  await writeFile(receiptPath,JSON.stringify({status:"starting"}),{flag:"wx",mode:0o600});
  const pool=await data(await request("/api/terrapod/v1/agent-pools/"+listener.pool),200,"Private pool lookup");
  assert.equal(pool.id,listener.pool);
  await confirmQualificationGateway(secrets.TRANSFER_URL,pool,secrets.QUALIFICATION_CHALLENGE_KEY);
  if (poolMode === "private") await waitForIsolatedListener({listener:listener.id,database:process.env.TP_QUAL_DATABASE_ID??""});
  const name="stock-remote-"+randomBytes(6).toString("hex");
  const ws=await data(await request(api+"/organizations/default/workspaces","POST",{data:{attributes:{name,"execution-mode":"remote",...(poolMode === "private" ? {"agent-pool-ids":[listener.pool]} : {})}}}),201,"Create remote workspace");
  const receipt={workspace:ws.id,name,pool:poolMode === "private" ? listener.pool : "hosted",listener:poolMode === "private" ? listener.id : null,status:"workspace-created",versions:[]};
  const save=()=>writeFile(receiptPath,JSON.stringify(receipt,null,2)+"\n",{mode:0o600}); await save();
  if (poolMode === "private" && process.env.TP_QUAL_PRIMARY_RUNNER === "true") {
    await data(await request(`/api/v1/workspaces/${ws.id}/private-runner-pools/${listener.pool}`, "PUT", {
      "no-policy": true, "no-cloud-identity": true,
    }), 200, "Opt in qualification workspace and pool");
  }
  const minted=await data(await request("/api/v1/workspaces/"+ws.id+"/tokens","POST"),201,"Mint scoped workspace token");
  assert.ok(typeof minted.token==="string");
  const root=await mkdtemp(join(tmpdir(),"terrapod-stock-remote-"));
  let interrupted=false, active;
  const stop=()=>{interrupted=true;active?.kill("SIGTERM");};
  process.on("SIGINT",stop);process.on("SIGTERM",stop);
  try {
    const paths=await prepareRemoteWorkspace(root,origin.hostname,name,minted.token);
    const env={PATH:process.env.PATH,HOME:paths.home,TF_CLI_CONFIG_FILE:paths.cli,TF_IN_AUTOMATION:"1",CHECKPOINT_DISABLE:"1"};
    async function command(label,args) {
      if (interrupted) throw new Error("Stock OpenTofu fixture interrupted");
      try {
        const pending=exec(tofu,args,{cwd:paths.workdir,env,timeout:360_000,maxBuffer:4*1024*1024});
        active=pending.child;
        return await pending;
      } catch(error) {
        try {await writeFile(join(fixture,`stock-remote-${poolMode}-${label.replaceAll(" ","-")}-error.txt`),`${error.stdout??""}\n${error.stderr??""}`,{mode:0o600,flag:"wx"});}
        catch { /* Preserve the original fixture failure. */ }
        throw new Error("Stock OpenTofu "+label+" failed");
      }
      finally {active=undefined;}
    }
    async function interactive() {
      if (interrupted) throw new Error("Stock OpenTofu fixture interrupted");
      return new Promise((resolveResult,reject)=>{
        const child=spawn(tofu,["apply","-no-color","-input=true"],{cwd:paths.workdir,env,stdio:["pipe","pipe","pipe"],timeout:360_000});
        active=child;
        let stdout="",stderr="",oversize=false;
        child.stdout.on("data",bytes=>{if(stdout.length<4*1024*1024)stdout+=bytes;else oversize=true;});
        child.stderr.on("data",bytes=>{if(stderr.length<4*1024*1024)stderr+=bytes;else oversize=true;});
        child.once("error",()=>reject(new Error("Stock OpenTofu interactive apply failed")));
        child.once("close",async(code,signal)=>{
          active=undefined;
          if(code===0&&!oversize&&!interrupted){resolveResult(stdout);return;}
          try {await writeFile(join(fixture,`stock-remote-${poolMode}-interactive-error.txt`),`exit=${code} signal=${signal} oversize=${oversize} interrupted=${interrupted}\n${stdout}\n${stderr}`,{mode:0o600,flag:"wx"});}
          catch { /* Preserve the original fixture failure. */ }
          reject(new Error("Stock OpenTofu interactive apply failed"));
        });
        child.stdin.end("yes\n");
      });
    }
    async function verify(value) {
      const state=await data(await request(api+"/workspaces/"+ws.id+"/current-state-version"),200,"Current state");
      const downloaded=await fetch(state.attributes["hosted-state-download-url"]);assert.equal(downloaded.status,200);
      const document=await downloaded.json();
      assert.equal(document.resources?.[0]?.instances?.[0]?.attributes?.input?.value,value);
      receipt.versions.push(state.id);await save();
    }
    await command("init",["init","-no-color","-input=false"]);
    await command("speculative plan",["plan","-no-color","-input=false"]);
    assert.equal((await request(api+"/workspaces/"+ws.id+"/current-state-version")).status,404);
    receipt.status="speculative-plan-passed";await save();
    await command("auto-approved apply",["apply","-no-color","-input=false","-auto-approve"]);await verify("stock-remote-initial");
    await writeFile(paths.main,replaceFixture(await readFile(paths.main,"utf8"),"stock-remote-initial","stock-remote-approved"),{mode:0o600});
    assert.match(await interactive(),/Only 'yes' will be accepted/);await verify("stock-remote-approved");
    await writeFile(paths.main,replaceFixture(await readFile(paths.main,"utf8"),"stock-remote-approved","stock-remote-saved"),{mode:0o600});
    await command("saved plan",["plan","-no-color","-input=false","-out=saved.tfplan"]);
    await command("saved-plan apply",["apply","-no-color","-input=false","saved.tfplan"]);await verify("stock-remote-saved");
    if (poolMode === "hosted") {
      const database=process.env.TP_QUAL_DATABASE_ID ?? "";
      assert.match(database,/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
      const cf=fileURLToPath(new URL("../node_modules/.bin/cf",import.meta.url));
      const sql=`SELECT count(*), sum(CASE WHEN a.owner <> 'hosted' THEN 1 ELSE 0 END) FROM run_attempts a JOIN managed_runs r ON r.id=a.run_id WHERE r.workspace_id='${ws.id}'`;
      const {stdout}=await exec(cf,["d1","raw",database,"--sql",sql],{timeout:20_000,maxBuffer:64*1024});
      const row=JSON.parse(stdout)?.[0]?.results?.rows?.[0];
      assert.ok(row && row[0] >= 7 && row[1] === 0, "Hosted attempts were not independently verified");
    }
    receipt.status="passed";await save();
    console.log(JSON.stringify({check:"stock-opentofu-remote",workspace:ws.id,pool:receipt.pool,versions:receipt.versions}));
  } finally {
    process.off("SIGINT",stop);process.off("SIGTERM",stop);
    await rm(root,{recursive:true,force:true});
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main().catch(error=>{console.error("Stock remote fixture failed:",error.message);process.exitCode=1});

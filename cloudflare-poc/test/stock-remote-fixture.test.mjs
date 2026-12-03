import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { prepareRemoteWorkspace, replaceFixture, assertOpenTofuVersion, waitForIsolatedListener } from "./stock-remote-hosted.mjs";

test("stock remote fixture puts scoped credentials outside the uploaded module",async()=>{
  const root=await mkdtemp(join(tmpdir(),"terrapod-stock-setup-"));
  try {
    const paths=await prepareRemoteWorkspace(root,"terrapod-qual-deadbeef.example.test","stock-remote-fixture","fixture-token");
    assert.deepEqual(await readdir(paths.workdir),["main.tf"]);
    assert.equal((await stat(paths.cli)).mode & 0o777,0o600);
    assert.match(await readFile(paths.cli,"utf8"),/fixture-token/);
    const source=await readFile(paths.main,"utf8");assert.doesNotMatch(source,/fixture-token/);
    assert.match(source,/cloud/);
    assert.match(replaceFixture(source,"stock-remote-initial","stock-remote-approved"),/stock-remote-approved/);
    assert.throws(()=>replaceFixture(source,"missing","x"));
    await assert.rejects(prepareRemoteWorkspace(join(root,"bad"),"attacker.example","fixture","token"));
  } finally {await rm(root,{recursive:true,force:true});}
});


test("stock remote fixture rejects an unpinned or shim-selected OpenTofu version",async()=>{
  const fake=version=>async(binary,args,options)=>{
    assert.equal(binary,"tofu");assert.deepEqual(args,["version","-json"]);assert.equal(options.env.HOME,"/isolated");
    return {stdout:JSON.stringify({terraform_version:version})};
  };
  await assertOpenTofuVersion("tofu","/isolated",fake("1.12.4"));
  await assert.rejects(assertOpenTofuVersion("tofu","/isolated",fake("1.13.11")));
});

test("listener preflight restarts the disposable deployment and waits for a new isolated heartbeat",async()=>{
  let ms=0,reads=0,restarts=0;
  const run=async(binary,args)=>{
    if(binary==="docker"){if(args.includes("restart"))restarts++; else assert.ok(args.includes("status"));return {stdout:""};}
    assert.equal(args[0],"d1");reads++;
    const stamp=reads<=2?90:reads===3?101:103;
    return {stdout:JSON.stringify([{results:{rows:[[100+reads-1,stamp]]}}])};
  };
  await waitForIsolatedListener({listener:"listener-11111111-1111-4111-8111-111111111111",database:"22222222-2222-4222-8222-222222222222",run,clock:()=>ms,sleep:async delay=>{ms+=delay},timeout:10_000});
  assert.equal(restarts,1);assert.equal(reads,4);
});

test("listener preflight fails closed for stale receipts and malformed identifiers",async()=>{
  let ms=0;
  const run=async(binary)=>binary==="docker"?{stdout:""}:{stdout:JSON.stringify([{results:{rows:[[100,90]]}}])};
  const args={listener:"listener-11111111-1111-4111-8111-111111111111",database:"22222222-2222-4222-8222-222222222222",run,clock:()=>ms,sleep:async delay=>{ms+=delay},timeout:4000};
  await assert.rejects(waitForIsolatedListener(args),/No fresh isolated listener heartbeat/);
  await assert.rejects(waitForIsolatedListener({...args,database:"bad"}));
});

import assert from "node:assert/strict";
import {test} from "node:test";
import {DatabaseSync} from "node:sqlite";
import {pauseRunner,rejectedRunnerWrites,FIXTURE_JOB_DEADLINE_SECONDS} from "./paused-runner.mjs";
import {listenerRowsQuery,prepareListenerRejoin,qualifiedListener} from "./fixture-listener-proof.mjs";

const id="a".repeat(64), uid="pod-uid", name="tprun-0123456789abcdef-apply";
function fixture() {
  let state="baseline", task="RUNNING", uidNow=uid, retries=1, deadline=720, startTime="2026-12-03T22:00:00Z", calls=[];
  const options={jobName:name,expectedImage:"runner:beta7",baseline:"baseline",
    now:()=>Date.parse("2026-12-03T22:01:00Z"),
    currentState:async()=>state, patchJob:async (job, patch)=>{assert.equal(job,name);assert.deepEqual(patch,{spec:{backoffLimit:0,activeDeadlineSeconds:FIXTURE_JOB_DEADLINE_SECONDS}});retries=0;deadline=FIXTURE_JOB_DEADLINE_SECONDS;calls.push("patch");},
    getJob:async()=>({metadata:{name},status:{startTime},spec:{backoffLimit:retries,activeDeadlineSeconds:deadline,template:{spec:{restartPolicy:"Never",containers:[{name:"runner",image:"runner:beta7"}]}}}}),
    getPods:async()=>[{metadata:{name:"pod",uid:uidNow},status:{containerStatuses:[{name:"runner",restartCount:0,containerID:"containerd://"+id,state:{running:{}}}]}}],
    pause:async x=>{assert.equal(x,id); calls.push("pause");task="PAUSED";}, taskState:async()=>task};
  return {options,calls,setState:v=>state=v,setUID:v=>uidNow=v,setTask:v=>task=v,setStart:v=>startTime=v,setDeadline:v=>deadline=v};
}
test("pause targets the exact task after disabling retries and preserves the state pointer",async()=>{
  const f=fixture(), r=await pauseRunner(f.options);
  assert.deepEqual(f.calls,["patch","pause"]); assert.deepEqual(r,{pod:"pod",podUID:uid,containerID:id,paused:true});
});
test("pause fails closed for a changed state, replaced pod, or task not paused",async()=>{
  const a=fixture(); a.setState("new"); await assert.rejects(pauseRunner(a.options)); assert.deepEqual(a.calls,[]);
  const b=fixture(), original=b.options.pause; b.options.pause=async id=>{await original(id);b.setUID("replacement");}; await assert.rejects(pauseRunner(b.options));
  const c=fixture(); c.options.pause=async()=>{}; await assert.rejects(pauseRunner(c.options));
});
test("pause refuses an unchanged deadline or insufficient remaining time",async()=>{
  const a=fixture(), patch=a.options.patchJob; a.options.patchJob=async(...args)=>{await patch(...args);a.setDeadline(720);}; await assert.rejects(pauseRunner(a.options),/deadline/i);
  const b=fixture(); b.setStart("2026-12-03T21:00:00Z"); await assert.rejects(pauseRunner(b.options),/enough time/);
  assert.deepEqual(b.calls,["patch"]);
  const c=fixture(); c.setStart(undefined); await assert.rejects(pauseRunner(c.options),/start time/);
});
test("runner proof demands separate actual upload and callback rejection, and never returns log content",()=>{
  const state="FATAL: state upload failed — caller will flag state-diverged status=401";
  const callback="state-diverged signal POST failed status=409";
  assert.equal(rejectedRunnerWrites(state),null);
  assert.equal(rejectedRunnerWrites(state+"\nstate-diverged signal POST failed status=200"),null);
  assert.deepEqual(rejectedRunnerWrites("private-content\n"+state+"\n"+callback),{state:401,callback:409});
  assert.deepEqual(rejectedRunnerWrites("FATAL: state upload failed \u001b[36mstatus\u001b[0m=\u001b[1m401\u001b[0m\nstate-diverged signal POST failed \u001b[36mstatus\u001b[0m=\u001b[1m409\u001b[0m"),{state:401,callback:409});
});
test("enrollment requires exactly one consumed token and a fresh nonrevoked listener heartbeat",()=>{
  const pool="apool-00000000-0000-0000-0000-000000000001",listener="listener-00000000-0000-0000-0000-000000000001",token="at-00000000-0000-0000-0000-000000000001";
  const row=[listener,1000,1100,0,token,1,1020];
  assert.deepEqual(qualifiedListener([row],pool),{id:listener,pool,token});
  assert.equal(qualifiedListener([],pool),null);
  assert.equal(qualifiedListener([[listener,900,1100,0,token,1,1020]],pool),null);
  assert.equal(qualifiedListener([[listener,1000,1019,0,token,1,1020]],pool),null);
  assert.equal(qualifiedListener([[listener,1000,1100,1,token,1,1020]],pool),null);
  assert.throws(()=>qualifiedListener([row,row],pool));
});
test("rejoin proof selects its exact consumed token when historical tokens remain",()=>{
  const pool="apool-00000000-0000-0000-0000-000000000001",listener="listener-00000000-0000-0000-0000-000000000001";
  const old="at-00000000-0000-0000-0000-000000000001",fresh="at-00000000-0000-0000-0000-000000000002";
  const db=new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE listener_names(listener_id TEXT,pool_id TEXT); CREATE TABLE private_listeners(id TEXT,heartbeat_at INTEGER,expires_at INTEGER,revoked INTEGER); CREATE TABLE listener_join_tokens(id TEXT,pool_id TEXT,use_count INTEGER)");
    db.prepare("INSERT INTO listener_names VALUES (?,?)").run(listener,pool);
    db.prepare("INSERT INTO private_listeners VALUES (?,unixepoch(),unixepoch()+3600,0)").run(listener);
    const insert=db.prepare("INSERT INTO listener_join_tokens VALUES (?,?,1)"); insert.run(old,pool); insert.run(fresh,pool);
    const unfiltered=db.prepare(listenerRowsQuery(pool)).all().map(row=>Object.values(row));
    assert.equal(unfiltered.length,2); assert.throws(()=>qualifiedListener(unfiltered,pool));
    const filtered=db.prepare(listenerRowsQuery(pool,fresh)).all().map(row=>Object.values(row));
    assert.deepEqual(qualifiedListener(filtered,pool,fresh),{id:listener,pool,token:fresh});
    assert.throws(()=>qualifiedListener(filtered,pool,old),/different join token/);
    assert.throws(()=>listenerRowsQuery(pool,"at-invalid"));
  } finally {db.close();}
});
test("rejoin installs one fresh token and reuses an installed receipt safely",async()=>{
  const pool="apool-00000000-0000-0000-0000-000000000001",listener="listener-00000000-0000-0000-0000-000000000001";
  const old="at-00000000-0000-0000-0000-000000000001",fresh="at-00000000-0000-0000-0000-000000000002";
  let record=null, created=0, installed=0;
  const options={pool,rows:[[listener,800,999,0,old,1,1000]],
    readReceipt:async()=>record,
    writeReceipt:async(value,initial)=>{if(initial)assert.equal(record,null);record=value;},
    createToken:async()=>{created++;return {id:fresh,attributes:{token:"at-"+"a".repeat(43)}};},
    installToken:async raw=>{assert.equal(raw,"at-"+"a".repeat(43));installed++;}};
  const result=await prepareListenerRejoin(options);
  assert.equal(result.token,fresh);assert.deepEqual([...result.listenerIDs],[listener]);
  assert.equal(created,1);assert.equal(installed,1);assert.deepEqual(record,{status:"installed",pool,token:fresh});
  options.rows=[[listener,1000,4600,0,old,1,1000],[listener,1000,4600,0,fresh,1,1000]];
  assert.equal((await prepareListenerRejoin(options)).token,fresh);
  assert.equal(created,1);assert.equal(installed,1);
  record={status:"installing",pool,token:fresh};
  await assert.rejects(prepareListenerRejoin(options),/Incomplete rejoin/);
  assert.equal(created,1);assert.equal(installed,1);
  record=null;
  await assert.rejects(prepareListenerRejoin(options),/expired/);
  assert.equal(created,1);
});

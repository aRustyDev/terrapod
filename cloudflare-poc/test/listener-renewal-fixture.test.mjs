import assert from "node:assert/strict";
import {test} from "node:test";
import {renewalObserved,renewalManifest,renewedHeartbeatAfterOldExpiry,renewalOrigin} from "./listener-renewal-hosted.mjs";
import {readFile} from "node:fs/promises";
import {qualificationCommands} from "../deploy/spectrum-switch-exec.mjs";

test("renewal receipt requires a changed Secret version and certificate agreeing with D1",()=>{
  const old={secretVersion:"1",fingerprint:"old"};
  assert.equal(renewalObserved(old,{secretVersion:"2",secretFingerprint:"new",databaseFingerprint:"new"}),true);
  assert.equal(renewalObserved(old,{secretVersion:"1",secretFingerprint:"new",databaseFingerprint:"new"}),false);
  assert.equal(renewalObserved(old,{secretVersion:"2",secretFingerprint:"old",databaseFingerprint:"old"}),false);
  assert.equal(renewalObserved(old,{secretVersion:"2",secretFingerprint:"new",databaseFingerprint:"different"}),false);
});

test("renewal proof requires a fresh heartbeat after the old certificate expires",()=>{
  const cert={fingerprint:"new"}, oldExpiry=100_000;
  assert.equal(renewedHeartbeatAfterOldExpiry(oldExpiry,cert,110,104,"new"),true);
  assert.equal(renewedHeartbeatAfterOldExpiry(oldExpiry,cert,110,103,"new"),false);
  assert.equal(renewedHeartbeatAfterOldExpiry(oldExpiry,cert,140,104,"new"),false);
  assert.equal(renewedHeartbeatAfterOldExpiry(oldExpiry,cert,110,104,"old"),false);
});

test("renewal manifest keeps the pinned image and a distinct listener identity",async()=>{
  const template=await readFile(new URL("../deploy/kind/listener.yaml",import.meta.url),"utf8");
  const result=renewalManifest(template,"https://upload-poc.example.test","renewal-0123456789");
  assert.match(result,/namespace: terrapod-phase1-renewal/);
  assert.match(result,/image: terrapod-phase1-listener:beta7/);
  assert.match(result,/TERRAPOD_LISTENER_NAME\n\s+value: "renewal-0123456789"/);
  assert.match(result,/TERRAPOD_LISTENER_CERT_TTL_SECONDS\n\s+value: "120"/);
});

test("automatic renewal has an explicit guarded Spectrum mode",()=>{
  const steps=qualificationCommands("/protected/secrets.json","/protected/fixture","listener-renewal");
  assert.equal(steps.length,1);assert.match(steps[0].script,/listener-renewal-hosted\.mjs$/);
});

test("direct renewal origin is explicitly restricted to the named isolated Worker",()=>{
  const p="terrapod-qual-deadbeef", origin="https://terrapod-qual-deadbeef.example.test", gateway="https://upload-poc.example.test";
  assert.equal(renewalOrigin(p,origin,gateway,false),gateway);
  assert.equal(renewalOrigin(p,origin,gateway,true),origin);
  assert.throws(()=>renewalOrigin(p,"https://attacker.example",gateway,true));
  assert.throws(()=>renewalOrigin("terrapod-poc",origin,gateway,true));
});

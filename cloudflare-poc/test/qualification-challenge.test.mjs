import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { build } from "esbuild";
import control from "../cloudflare.config.ts";

const bundle=await build({entryPoints:["src/control.ts"],bundle:true,format:"esm",platform:"node",write:false,external:["cloudflare:workers"]});
const {handle}=await import("data:text/javascript;base64,"+Buffer.from(bundle.outputFiles[0].text).toString("base64"));
const key="b3".repeat(32), nonce="a1".repeat(16), pool="apool-01234567-89ab-cdef-0123-456789abcdef", name="isolated-pool";
const request=(n=nonce,p=pool,method="GET")=>new Request(`https://fixture/.well-known/terrapod-qualification/${n}/${p}`,{method});
test("isolated challenge signs the fresh nonce and selected pool without exposing its key",async()=>{
  const env={QUALIFICATION_CHALLENGE_KEY:key,DB:{prepare(sql){
    assert.match(sql,/SELECT id, name FROM listener_pools/);
    return {bind(id){assert.equal(id,pool);return {async first(){return {id:pool,name}}}}};
  }}};
  const response=await handle(request(),env);
  assert.equal(response.status,200);assert.equal(response.headers.get("cache-control"),"no-store");
  const value=await response.json();assert.deepEqual(Object.keys(value).sort(),["id","name","proof"]);
  assert.equal(value.id,pool);assert.equal(value.name,name);
  assert.equal(value.proof,createHmac("sha256",Buffer.from(key,"hex")).update(`terrapod-qualification:v1\n${nonce}\n${pool}\n${name}`).digest("hex"));
  assert.ok(!JSON.stringify(value).includes(key));
  await assert.rejects(handle(request(),{}),error=>error.status===404);
  await assert.rejects(handle(request("not-a-nonce"),env),error=>error.status===404);
  await assert.rejects(handle(request(nonce,pool,"POST"),env),error=>error.status===404);
  await assert.rejects(handle(request(),{...env,DB:{prepare(){return {bind(){return {async first(){return null}}}}}}}),error=>error.status===404);
});
test("only qualification profiles bind a challenge key",()=>{
  const before=process.env.TP_QUAL_PREFIX;
  process.env.TP_QUAL_PREFIX="terrapod-qual-deadbeef";
  try {
    for(const mode of ["poc-isolated-qual","poc-isolated-qual-sso","poc-scale-qual","poc-scale-qual-sso"])
      assert.ok(control({mode}).worker.env.QUALIFICATION_CHALLENGE_KEY,mode);
    for(const mode of ["poc","poc-spectrum","poc-spectrum-sso","poc-scale","poc-scale-sso"])
      assert.equal(control({mode}).worker.env.QUALIFICATION_CHALLENGE_KEY,undefined,mode);
  } finally {if(before===undefined)delete process.env.TP_QUAL_PREFIX;else process.env.TP_QUAL_PREFIX=before}
});

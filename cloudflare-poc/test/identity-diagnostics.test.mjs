import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
const bundled=await build({entryPoints:["src/identity.ts"],bundle:true,write:false,format:"esm",platform:"node",target:"es2024"});
const {exchangeOIDCToken,identityStorage}=await import("data:text/javascript;base64,"+Buffer.from(bundled.outputFiles[0].text).toString("base64"));

test("identity transport and database failures report stages without leaking underlying errors",async()=>{
  for(const stage of ["state","principal","code","assertion"]) {
    await assert.rejects(identityStorage(stage,async()=>{throw new Error("secret assertion token SQL")}),
      error=>error.status===503 && error.message===`Identity ${stage} storage unavailable`);
  }
  const fields=new URLSearchParams({code:"fixture-secret",client_secret:"fixture-password"});
  await assert.rejects(exchangeOIDCToken("https://idp.invalid/token",fields,async()=>{throw new Error("fixture-secret")} ),
    error=>error.status===503 && error.message==="Identity token exchange unavailable (other)");
  await assert.rejects(exchangeOIDCToken("https://idp.invalid/token",fields,async()=>{throw new TypeError("fixture-secret")} ),
    error=>error.status===503 && error.message==="Identity token exchange unavailable (type-error)");
  const response=await exchangeOIDCToken("https://idp.invalid/token",fields,async(url,options)=>{
    assert.equal(url,"https://idp.invalid/token");assert.equal(options.method,"POST");assert.equal(options.redirect,"manual");
    return new Response(null,{status:200});
  });
  assert.equal(response.status,200);
  let calls=0;
  await assert.rejects(exchangeOIDCToken("https://idp.invalid/token",fields,async(_url,options)=>{
    calls++;assert.equal(options.redirect,"manual");
    return new Response(null,{status:302,headers:{location:"https://untrusted.invalid/"}});
  }),error=>error.status===401 && error.message==="Identity provider rejected login");
  assert.equal(calls,1,"redirect must never trigger a second credential-bearing request");
});

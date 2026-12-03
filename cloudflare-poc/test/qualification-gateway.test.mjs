import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { confirmQualificationGateway } from "./qualification-gateway.mjs";

const pool={id:"apool-01234567-89ab-cdef-0123-456789abcdef",attributes:{name:"isolated"}};
const key="ef".repeat(32), gateway="https://upload-poc.example.test";
function valid(url,options) {
  assert.equal(url.origin,gateway);
  assert.equal(options.headers.authorization,undefined,"Never send a bearer to the public origin");
  const match=/^\/\.well-known\/terrapod-qualification\/([a-f0-9]{32})\/(.+)$/.exec(url.pathname);
  assert.ok(match);assert.equal(match[2],pool.id);
  const value=`terrapod-qualification:v1\n${match[1]}\n${pool.id}\n${pool.attributes.name}`;
  return Response.json({id:pool.id,name:pool.attributes.name,proof:createHmac("sha256",Buffer.from(key,"hex")).update(value).digest("hex")});
}
test("a fresh keyed origin and pool proof is required before qualification",async()=>{
  await confirmQualificationGateway(gateway,pool,key,valid);
  await assert.rejects(confirmQualificationGateway("https://attacker.example",pool,key,valid));
  await assert.rejects(confirmQualificationGateway(gateway,pool,"bad",valid));
  await assert.rejects(confirmQualificationGateway(gateway,pool,key,async()=>Response.json({id:pool.id,name:pool.attributes.name,proof:"00".repeat(32)})),/proof differs/);
  await assert.rejects(confirmQualificationGateway(gateway,pool,key,async()=>Response.json({id:"other",name:pool.attributes.name,proof:"00".repeat(32)})),/different pool/);
});
test("preflight retries bounded transient failures but never retries malformed proof",async()=>{
  let calls=0, waits=0;
  await confirmQualificationGateway(gateway,pool,key,async(...args)=>{
    calls++;if(calls<3)throw new TypeError("network error");return valid(...args);
  },async()=>{waits++});
  assert.equal(calls,3);assert.equal(waits,2);
  calls=0;
  await confirmQualificationGateway(gateway,pool,key,async(...args)=>{
    calls++;return calls===1?new Response(null,{status:503}):valid(...args);
  },async()=>{});
  assert.equal(calls,2);
  calls=0;
  await assert.rejects(confirmQualificationGateway(gateway,pool,key,async()=>{calls++;return new Response(null,{status:401})},async()=>{}));
  assert.equal(calls,1);
  calls=0;
  await assert.rejects(confirmQualificationGateway(gateway,pool,key,async()=>{calls++;throw new TypeError("private network detail")},async()=>{}),error=>!error.message.includes("private network detail"));
  assert.equal(calls,180);
});
test("404 observations classify the fixed Go response without leaking arbitrary bodies",async()=>{
  let calls=0;
  await assert.rejects(confirmQualificationGateway(gateway,pool,key,async()=>{
    calls++;return new Response("404 page not found\n",{status:404,headers:{"content-type":"text/plain; charset=utf-8"}});
  },async()=>{}), error=>error.message.includes('"go404":180') && error.message.includes('"contentType":"text/plain"'));
  assert.equal(calls,180);
  calls=0;
  await assert.rejects(confirmQualificationGateway(gateway,pool,key,async()=>{
    calls++;return new Response("private response body that must not leak",{status:404,headers:{"content-type":"text/plain"}});
  },async()=>{}),error=>!error.message.includes("private response body"));
  assert.equal(calls,180);
});
test("preflight can converge after more than two minutes without sending a bearer",async()=>{
  let calls=0;
  await confirmQualificationGateway(gateway,pool,key,async(...args)=>{
    calls++;return calls<=70?new Response("404 page not found\n",{status:404,headers:{"content-type":"text/plain"}}):valid(...args);
  },async()=>{});
  assert.equal(calls,71);
});

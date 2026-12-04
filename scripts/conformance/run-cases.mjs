import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
const api='/api/tfe/v2';
function archive() {
 const data=Buffer.from('terraform { required_version = ">= 1.0.0" }\noutput "fixture" { value = "ok" }\n');
 const h=Buffer.alloc(512); const write=(at,n,s)=>h.write(s,at,n,'ascii'); const oct=(at,n,v)=>write(at,n,v.toString(8).padStart(n-1,'0')+'\0');
 write(0,100,'main.tf');oct(100,8,0o644);oct(108,8,0);oct(116,8,0);oct(124,12,data.length);oct(136,12,0);h.fill(32,148,156);write(156,1,'0');write(257,6,'ustar\0');write(263,2,'00');oct(148,8,h.reduce((a,b)=>a+b,0));
 return gzipSync(Buffer.concat([h,data,Buffer.alloc((512-data.length%512)%512),Buffer.alloc(1024)]));
}
async function request(f,path,method='GET',body) {
 const headers={authorization:`Bearer ${f.adminToken}`,accept:'application/vnd.api+json'};
 if(body!==undefined) headers['content-type']='application/vnd.api+json';
 const r=await fetch(new URL(path,f.origin),{method,headers,body:body===undefined?undefined:JSON.stringify(body),redirect:'manual',signal:AbortSignal.timeout(15000)});
 let json;try{json=await r.json();}catch{json=null;}return {status:r.status,json};
}
const schema={executionMode:'enum',workspaceStatus:'number',configStatus:'number',uploadStatus:'number',runStatus:'number',cancelStatus:'number',readStatus:'number',stateStatus:'number',uploadSameOrigin:'boolean',cancelled:'boolean'};
export const cases=[{id:'run.configured-cancellation',title:'Cancel a configured run',evidence:'local',schema, enums:{executionMode:['agent']},
 validateSource:x=>x.executionMode==='agent' && x.workspaceStatus===201 && x.configStatus===201 && x.uploadSameOrigin && x.uploadStatus===200 && x.runStatus===201 && x.cancelStatus===200 && x.readStatus===200 && x.cancelled && x.stateStatus===404,
 async run(f) {
  const out={executionMode:'agent',workspaceStatus:0,configStatus:0,uploadStatus:0,runStatus:0,cancelStatus:0,readStatus:0,stateStatus:0,uploadSameOrigin:false,cancelled:false};
  const ws=await request(f,api+'/organizations/default/workspaces','POST',{data:{type:'workspaces',attributes:{name:'conformance-'+randomUUID(),'execution-mode':out.executionMode}}});out.workspaceStatus=ws.status;
  const wid=ws.json?.data?.id;if(typeof wid!=='string')return out;
  const cv=await request(f,api+'/workspaces/'+encodeURIComponent(wid)+'/configuration-versions','POST',{data:{type:'configuration-versions',attributes:{'auto-queue-runs':false,speculative:true}}});out.configStatus=cv.status;
  const cid=cv.json?.data?.id, raw=cv.json?.data?.attributes?.['upload-url']; let upload;
  try {upload=new URL(raw,f.origin);out.uploadSameOrigin=upload.origin===new URL(f.origin).origin && !upload.username && !upload.password;}catch{}
  if(typeof cid!=='string'||!out.uploadSameOrigin)return out;
  const u=await fetch(upload,{method:'PUT',body:archive(),headers:{'content-type':'application/octet-stream'},redirect:'manual',signal:AbortSignal.timeout(15000)});out.uploadStatus=u.status;await u.arrayBuffer();
  if(u.status!==200)return out;
  const run=await request(f,api+'/runs','POST',{data:{type:'runs',attributes:{},relationships:{workspace:{data:{type:'workspaces',id:wid}},'configuration-version':{data:{type:'configuration-versions',id:cid}}}}});out.runStatus=run.status;
  const rid=run.json?.data?.id;if(typeof rid!=='string')return out;
  const path=api+'/runs/'+encodeURIComponent(rid);
  const cancelled=await request(f,path+'/actions/cancel','POST',{});out.cancelStatus=cancelled.status;
  const read=await request(f,path);out.readStatus=read.status;out.cancelled=read.json?.data?.attributes?.status==='canceled';
  out.stateStatus=(await request(f,api+'/workspaces/'+encodeURIComponent(wid)+'/current-state-version')).status;
  return out;
 }}];

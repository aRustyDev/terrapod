import { createHash, randomBytes, randomUUID, sign, X509Certificate } from 'node:crypto';

const api = '/api/terrapod/v1';
async function call(f, path, {method='GET', body, auth=true} = {}) {
 const headers = {'accept':'application/vnd.api+json'};
 if (auth) headers.authorization = `Bearer ${f.adminToken}`;
 if (body !== undefined) headers['content-type'] = 'application/vnd.api+json';
 const response = await fetch(new URL(path,f.origin), {method,headers,body:body === undefined ? undefined : JSON.stringify(body),redirect:'manual',signal:AbortSignal.timeout(15000)});
 let data; try {data = await response.json();} catch {data = null;}
 return {status:response.status, body:data};
}
async function pool(f) {
 const name = 'conformance-' + randomUUID();
 const result = await call(f,api+'/agent-pools',{method:'POST',body:{data:{type:'agent-pools',attributes:{name}}}});
 return {name,result,id:result.body?.data?.id};
}
const sourceOk = x => x.createStatus === 201 && x.resourceType && x.hasId && x.nameMatches && x.readStatus === 200 && x.readMatches;
export const cases = [
 {id:'listener.pool',title:'Listener pool create and read',evidence:'local',
  schema:{createStatus:'number',resourceType:'boolean',hasId:'boolean',nameMatches:'boolean',readStatus:'number',readMatches:'boolean'},
  validateSource:sourceOk,
  async run(f) {
   const {name,result,id} = await pool(f);
   const read = typeof id === 'string' ? await call(f,api+'/agent-pools/'+encodeURIComponent(id)) : {status:0,body:null};
   return {createStatus:result.status,resourceType:result.body?.data?.type==='agent-pools',hasId:typeof id==='string' && id.startsWith('apool-'),nameMatches:result.body?.data?.attributes?.name===name,readStatus:read.status,readMatches:read.body?.data?.id===id && read.body?.data?.attributes?.name===name};
  }},
 {id:'listener.pool-anonymous',title:'Anonymous listener pool access',evidence:'local',schema:{status:'number',hasErrors:'boolean'},
  validateSource:x=>x.status===401 && x.hasErrors,
  async run(f) {const r=await call(f,api+'/agent-pools',{auth:false});return {status:r.status,hasErrors:Array.isArray(r.body?.errors) || typeof r.body?.detail==='string'};}},
 {id:'listener.join-token',title:'Listener pool join-token issuance',evidence:'local',
  schema:{poolStatus:'number',status:'number',resourceType:'boolean',hasToken:'boolean'},
  validateSource:x=>x.poolStatus===201 && x.status===201 && x.resourceType && x.hasToken,
  async run(f) {
   const {result,id}=await pool(f);
   const r=typeof id==='string'?await call(f,api+'/agent-pools/'+encodeURIComponent(id)+'/tokens',{method:'POST',body:{data:{type:'authentication-tokens',attributes:{'max-uses':1}}}}):{status:0,body:null};
   return {poolStatus:result.status,status:r.status,resourceType:r.body?.data?.type==='authentication-tokens',hasToken:typeof r.body?.data?.attributes?.token==='string' && r.body.data.attributes.token.length>0};
  }},
];
// The adapter must implement these observers with the unchanged pinned listener wire
// protocol, isolated CA, and its own short-lived credentials. The runner must skip
// and report these explicitly when capabilities are missing, never call a stub.
export const capabilityCases = [
 {id:'listener.join-heartbeat',title:'Listener join and signed heartbeat',evidence:'local',requires:['listener-join-heartbeat'],
  schema:{joinStatus:'number',heartbeatStatus:'number',hasIdentity:'boolean'},
  validateSource:x=>x.joinStatus===201 && x.heartbeatStatus===200 && x.hasIdentity,
  async run(f) {
   const {result,id,name}=await pool(f);
   if(result.status!==201 || typeof id!=='string') throw new Error('listener pool provisioning failed');
   const token=await call(f,api+'/agent-pools/'+encodeURIComponent(id)+'/tokens',{method:'POST',body:{data:{attributes:{'max-uses':1}}}});
   const raw=token.body?.data?.attributes?.token;
   if(token.status!==201 || typeof raw!=='string') throw new Error('listener token provisioning failed');
   const joined=await call(f,api+'/agent-pools/join',{method:'POST',auth:false,body:{join_token:raw,name}});
   const c=joined.body?.data, hasIdentity=typeof c?.listener_id==='string' && typeof c?.certificate==='string' && typeof c?.private_key==='string';
   if(!hasIdentity) return {joinStatus:joined.status,heartbeatStatus:0,hasIdentity:false};
   const path=api+'/listeners/listener-'+c.listener_id+'/heartbeat', timestamp=String(Math.floor(Date.now()/1000)), nonce=randomBytes(24).toString('base64url');
   const headers={'content-type':'application/json','x-terrapod-listener-timestamp':timestamp,'x-terrapod-listener-nonce':nonce,
    'x-terrapod-listener-signature':sign(null,Buffer.from(['v1','POST',path,timestamp,nonce].join('\n')),c.private_key).toString('base64')};
   if(c.cert_header_mode==='fingerprint') headers['x-terrapod-client-cert-fingerprint']=createHash('sha256').update(new X509Certificate(c.certificate).raw).digest('hex');
   else headers['x-terrapod-client-cert']=Buffer.from(c.certificate).toString('base64');
   const response=await fetch(new URL(path,f.origin),{method:'POST',headers,body:JSON.stringify({capacity:1,active_runs:0,pod_name:'fixture'}),redirect:'manual',signal:AbortSignal.timeout(15000)});
   await response.arrayBuffer();
   return {joinStatus:joined.status,heartbeatStatus:response.status,hasIdentity};
  }},
 {id:'listener.job-stop-recovery',title:'Listener job stop and recovery',evidence:'local',requires:['listener-job-stop-recovery'],
  schema:{jobObserved:'boolean',stopObserved:'boolean',recovered:'boolean'},
  validateSource:x=>x.jobObserved && x.stopObserved && x.recovered,
  async run(f) {if(typeof f.listenerProtocol?.jobStopRecovery!=='function') throw new Error('listener-job-stop-recovery unavailable');return f.listenerProtocol.jobStopRecovery();}},
];

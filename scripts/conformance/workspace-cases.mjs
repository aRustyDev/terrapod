import { randomUUID } from 'node:crypto';
const list = '/api/tfe/v2/organizations/default/workspaces';
const token = () => `conformance-${randomUUID()}`;
async function req(f, path, method = 'GET', body) {
  const response = await fetch(new URL(path, f.origin), { method, headers: { authorization: `Bearer ${f.adminToken}`, accept: 'application/vnd.api+json', ...(body === undefined ? {} : { 'content-type': 'application/vnd.api+json' }) }, ...(body === undefined ? {} : {body}), redirect:'manual', signal:AbortSignal.timeout(15000) });
  let json=null; try { json=await response.json(); } catch {}
  return {status:response.status,json};
}
async function seed(f,name=token()) {
  const r=await req(f,list,'POST',JSON.stringify({data:{type:'workspaces',attributes:{name}}}));
  const id=r.json?.data?.id;
  if (![200,201].includes(r.status) || typeof id!=='string' || !id || r.json?.data?.type!=='workspaces') throw new Error('workspace seed failed');
  return {id,name};
}
const errors = r => ({status:r.status,errorsArray:Array.isArray(r.json?.errors),firstErrorObject:!!r.json?.errors?.[0] && typeof r.json.errors[0]==='object' && !Array.isArray(r.json.errors[0]),errorStatusString:typeof r.json?.errors?.[0]?.status==='string',hasData:!!r.json && Object.hasOwn(r.json,'data')});
const errorSchema={status:'number',errorsArray:'boolean',firstErrorObject:'boolean',errorStatusString:'boolean',hasData:'boolean'};
export const cases = [
 {id:'workspace.legacy-api-alias',title:'Workspace read through the legacy /api/v2 alias',evidence:'local',
  schema:{status:'number',sameId:'boolean',nameMatches:'boolean'},
  validateSource:v=>v.status===200 && v.sameId && v.nameMatches,
  async run(f) {
   const {id,name}=await seed(f);
   const result=await req(f,'/api/v2/organizations/default/workspaces/'+encodeURIComponent(name));
   return {status:result.status,sameId:result.json?.data?.id===id,nameMatches:result.json?.data?.attributes?.name===name};
  } },
 {id:'workspace.alias-by-id',title:'Workspace read by name and ID',evidence:'local',validateSource:v=>v.nameStatus===200 && v.idStatus===200 && v.sameId && v.nameMatches && v.idTypeMatches,schema:{nameStatus:'number',idStatus:'number',sameId:'boolean',nameMatches:'boolean',idTypeMatches:'boolean'},async run(f) {
  const {id,name}=await seed(f); const a=await req(f,`${list}/${encodeURIComponent(name)}`); const b=await req(f,`/api/tfe/v2/workspaces/${encodeURIComponent(id)}`);
  return {nameStatus:a.status,idStatus:b.status,sameId:typeof a.json?.data?.id==='string' && a.json.data.id===b.json?.data?.id,nameMatches:a.json?.data?.attributes?.name===name && b.json?.data?.attributes?.name===name,idTypeMatches:b.json?.data?.type==='workspaces'};
 }},
 {id:'workspace.pagination',title:'Workspace pagination across pages',evidence:'local',validateSource:v=>v.firstStatus===200 && v.secondStatus===200 && v.firstCount===1 && v.secondCount===1 && v.distinctIds && v.bothSeeded && v.paginationObject,schema:{firstStatus:'number',secondStatus:'number',firstCount:'number',secondCount:'number',distinctIds:'boolean',bothSeeded:'boolean',paginationObject:'boolean',totalCount:'number'},async run(f) {
  const prefix=token(), a=await seed(f,`${prefix}-a`), b=await seed(f,`${prefix}-b`);
  const query=n=>`${list}?${new URLSearchParams({'search[name]':prefix,'page[size]':'1','page[number]':String(n)})}`;
  const first=await req(f,query(1)),second=await req(f,query(2)); const x=Array.isArray(first.json?.data)?first.json.data:[],y=Array.isArray(second.json?.data)?second.json.data:[]; const ids=[x[0]?.id,y[0]?.id];
  return {firstStatus:first.status,secondStatus:second.status,firstCount:x.length,secondCount:y.length,distinctIds:typeof ids[0]==='string' && typeof ids[1]==='string' && ids[0]!==ids[1],bothSeeded:ids.includes(a.id) && ids.includes(b.id),paginationObject:!!first.json?.meta?.pagination && typeof first.json.meta.pagination==='object',totalCount:Number.isFinite(first.json?.meta?.pagination?.['total-count'])?first.json.meta.pagination['total-count']:-1};
 }},
 {id:'workspace.malformed-create',title:'Malformed workspace request',evidence:'local',validateSource:v=>[400,422].includes(v.status) && !v.hasData,schema:errorSchema,async run(f) {return errors(await req(f,list,'POST','{"data":'));}},
 {id:'workspace.missing-read',title:'Missing workspace error shape',evidence:'local',validateSource:v=>v.status===404 && !v.hasData,schema:errorSchema,async run(f) {return errors(await req(f,`${list}/${encodeURIComponent(token())}`));}},
 {id:'workspace.lock-unlock',title:'Workspace lock and unlock',evidence:'local',validateSource:v=>[200,204].includes(v.lockStatus) && [200,204].includes(v.unlockStatus) && v.locked && v.unlocked,schema:{lockStatus:'number',lockedReadStatus:'number',locked:'boolean',unlockStatus:'number',unlockedReadStatus:'number',unlocked:'boolean'},async run(f) {
  const {id}=await seed(f),base=`/api/tfe/v2/workspaces/${encodeURIComponent(id)}`; const lock=await req(f,`${base}/actions/lock`,'POST','{}'); let lockedRead,unlock;
  try {lockedRead=await req(f,base);} finally {unlock=await req(f,`${base}/actions/unlock`,'POST','{}');} const unlockedRead=await req(f,base);
  return {lockStatus:lock.status,lockedReadStatus:lockedRead.status,locked:lockedRead.json?.data?.attributes?.locked===true,unlockStatus:unlock.status,unlockedReadStatus:unlockedRead.status,unlocked:unlockedRead.json?.data?.attributes?.locked===false};
 }}
];

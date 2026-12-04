import assert from 'node:assert/strict';
import {cases} from './workspace-cases.mjs';
const records=[]; let mutation=false;
globalThis.fetch=async (url,options) => {
 const u=new URL(url), path=u.pathname, method=options.method;
 let status=200, body;
 if (method==='POST' && path.endsWith('/workspaces')) {
  try { const name=JSON.parse(options.body).data.attributes.name; const item={id:`ws-${records.length}`,name,locked:false}; records.push(item); status=201; body={data:{type:'workspaces',id:item.id,attributes:{name}}}; }
  catch { status=400; body={errors:[{status:'400'}]}; }
 } else if (path.endsWith('/workspaces')) {
  const matches=records.filter(r=>r.name.includes(u.searchParams.get('search[name]')||'')); const page=Number(u.searchParams.get('page[number]')||1); const slice=mutation ? matches.slice(0,1) : matches.slice(page-1,page);
  body={data:slice.map(r=>({id:r.id})),meta:{pagination:{'total-count':matches.length}}};
 } else {
  const parts=path.split('/'); const isAction=parts.includes('actions'); const key=isAction?parts.at(-3):parts.at(-1); const item=records.find(r=>r.id===key || r.name===key);
  if (!item) { status=404; body={errors:[{status:'404'}]}; }
  else { if (isAction) item.locked=parts.at(-1)==='lock'; body={data:{type:'workspaces',id:item.id,attributes:{name:item.name,locked:item.locked}}}; }
 }
 return new Response(JSON.stringify(body),{status});
};
const f={origin:'http://localhost',adminToken:'private'};
const results={}; for (const c of cases) results[c.id]=await c.run(f);
assert.equal(results['workspace.alias-by-id'].sameId,true);
assert.deepEqual([results['workspace.pagination'].firstCount,results['workspace.pagination'].secondCount,results['workspace.pagination'].bothSeeded],[1,1,true]);
assert.equal(results['workspace.malformed-create'].status,400);
assert.equal(results['workspace.missing-read'].status,404);
assert.equal(results['workspace.lock-unlock'].locked,true);
assert.equal(results['workspace.lock-unlock'].unlocked,true);
mutation=true; const changed=await cases.find(c=>c.id==='workspace.pagination').run(f); assert.equal(changed.distinctIds,false);
console.log('additional case checks passed');

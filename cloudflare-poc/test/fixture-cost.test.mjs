import assert from 'node:assert/strict';
import {test} from 'node:test';
import {build} from 'esbuild';
const out=await build({entryPoints:['src/fixture-cost.ts'],bundle:true,platform:'node',format:'esm',write:false});
const {fixtureRunCost,fixtureWorkspaceCost}=await import('data:text/javascript;base64,'+Buffer.from(out.outputFiles[0].text).toString('base64'));
const items=[{address:'vm.add',type:'vm',name:'add',change:'add',monthly:{min:10,max:20}},{address:'vm.remove',type:'vm',name:'remove',change:'remove',monthly:{min:2,max:5}},{address:'unknown.x',type:'unknown',name:'x',change:'add',monthly:null}];
test('run estimate contains deterministic ranges and unpriced resources; missing is 404',async()=>{
 const r=await fixtureRunCost('run-1',true,{previous:{min:100,max:110},items}).json();
 assert.equal(r.data.id,'cost-estimate-1'); assert.equal(r.data.type,'cost-estimates');
 assert.deepEqual(r.data.attributes.diff,{min:5,max:18}); assert.deepEqual(r.data.attributes.total,{min:105,max:128});
 assert.deepEqual(r.data.attributes.unpriced,[{address:'unknown.x',type:'unknown',change:'add'}]); assert.equal(fixtureRunCost('run-1',true,null).status,404); assert.equal(fixtureRunCost('run-1',false,null).status,403);
});
test('workspace cost requires state read and reports state provenance and totals',async()=>{
 const state={id:'sv-1',serial:7,createdAt:'2026-01-01T00:00:00Z',items};
 assert.equal(fixtureWorkspaceCost('ws-1',false,state).status,403);
 const d=(await fixtureWorkspaceCost('ws-1',true,state).json()).data;
 assert.equal(d.id,'workspace-cost-1'); assert.deepEqual(d.attributes.total,{min:12,max:25}); assert.deepEqual(d.attributes.previous,d.attributes.total); assert.deepEqual(d.attributes.diff,{min:0,max:0});
 assert.deepEqual(d.attributes['state-version'],{id:'sv-1',serial:7,'created-at':state.createdAt}); assert.ok(d.attributes.resources.every(r=>r.change==='noop')); assert.equal(d.attributes.unpriced[0].change,'noop');
 assert.deepEqual(d.relationships.workspace.data,{id:'ws-1',type:'workspaces'});
});
test('missing state has stable zero totals and no version',async()=>{
 const a=(await fixtureWorkspaceCost('ws-1',true,null).json()).data.attributes;
 assert.deepEqual(a.total,{min:0,max:0}); assert.deepEqual(a.previous,a.total); assert.deepEqual(a.diff,a.total); assert.equal(a['state-version'],null); assert.deepEqual(a.resources,[]); assert.deepEqual(a.unpriced,[]);
});

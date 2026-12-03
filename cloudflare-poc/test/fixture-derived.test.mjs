import assert from 'node:assert/strict';
import {test} from 'node:test';
import {build} from 'esbuild';
const out=await build({entryPoints:['src/fixture-derived.ts'],bundle:true,platform:'node',format:'esm',write:false});
const {fixtureCostEstimate,fixturePlanSummary}=await import('data:text/javascript;base64,'+Buffer.from(out.outputFiles[0].text).toString('base64'));
test('fixture costs retain unpriced items and deterministic deltas',()=>{
 const result=fixtureCostEstimate('run-one',100,[{address:'a',type:'vm',name:'a',change:'add',monthly:25},{address:'b',type:'unknown',name:'b',change:'add',monthly:null},{address:'c',type:'vm',name:'c',change:'remove',monthly:10}]);
 assert.deepEqual(result.data.attributes.diff,{min:15,max:15}); assert.equal(result.data.attributes.total.min,115); assert.equal(result.data.attributes.unpriced[0].address,'b');
});
test('optional fixture summary has pinned relationships and disabled yields no row',()=>{
 assert.equal(fixturePlanSummary('run-one',null),null);
 const r=fixturePlanSummary('run-one',{description:'Fixture',riskLevel:'low',model:'fixture',createdAt:'2026-01-01T00:00:00Z'});
 assert.equal(r.data.relationships.plan.data.id,'plan-one'); assert.equal(r.data.attributes.status,'ready');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {targetWritable} from './gate.mjs';
test('target gate fails closed unless its single row is writable',async()=>{
 const db=value=>({prepare(sql){assert.equal(sql,'SELECT writable FROM recovery_gate WHERE id=1');return {async first(){if(value instanceof Error)throw value;return value;}};}});
 assert.equal(await targetWritable(db(null)),false);
 assert.equal(await targetWritable(db(new Error('missing table'))),false);
 assert.equal(await targetWritable(db({writable:0})),false);
 assert.equal(await targetWritable(db({writable:'1'})),false);
 assert.equal(await targetWritable(db({writable:1})),true);
});

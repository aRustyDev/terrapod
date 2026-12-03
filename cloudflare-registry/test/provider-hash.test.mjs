import {test} from 'node:test';
import assert from 'node:assert/strict';
import {workerFixture} from './worker.mjs';
// Expected value cross-checked with golang.org/x/mod/sumdb/dirhash.HashZip.
const fixture=Buffer.from('UEsDBAoAAAAAAAKWg12V+QTbDQAAAA0AAAAIABwAYmV0YS50eHRVVAkAA7T/EWu0/xFrdXgLAAEE9gEAAAQAAAAAYmV0YSBjb250ZW50ClBLAwQKAAAAAAACloNd32io3g4AAAAOAAAACQAcAGFscGhhLnR4dFVUCQADtP8Ra7T/EWt1eAsAAQT2AQAABAAAAABhbHBoYSBjb250ZW50ClBLAQIeAwoAAAAAAAKWg12V+QTbDQAAAA0AAAAIABgAAAAAAAEAAACkgQAAAABiZXRhLnR4dFVUBQADtP8Ra3V4CwABBPYBAAAEAAAAAFBLAQIeAwoAAAAAAAKWg13faKjeDgAAAA4AAAAJABgAAAAAAAEAAACkgU8AAABhbHBoYS50eHRVVAUAA7T/EWt1eAsAAQT2AQAABAAAAABQSwUGAAAAAAIAAgCdAAAAoAAAAAAA','base64');
const compressed=Buffer.from('UEsDBBQAAAAIAB2Wg11wVUU61gAAAEAZAQAMABwAcmVwZWF0ZWQudHh0VVQJAAPq/xFr6v8Ra3V4CwABBPYBAAAEAAAAAO3IsQnAMAwAsL1X+DVDnKnQYvw/OSTSqK6/cmLlZOyvY9V+c+pp77333nvvvffee++9995777333nvvvffee++9995777333nvvvffee++9995777333nvvvffee++9995777333nvvvffee++9995777333nvvvffee++9995777333nvvvffee++9995777333nvvvffee++9995777333nvvvffee++9995777333nvvvffee++9995777333nvvvffee++9995777333nvvvff+4j9QSwECHgMUAAAACAAdloNdcFVFOtYAAABAGQEADAAYAAAAAAABAAAApIEAAAAAcmVwZWF0ZWQudHh0VVQFAAPq/xFrdXgLAAEE9gEAAAQAAAAAUEsFBgAAAAABAAEAUgAAABwBAAAAAA==','base64');
const bom=Buffer.from('UEsDBBQAAAgIAJyWg11DvrfoAwAAAAEAAAALAAAA77u/ZmlsZS50eHRLBABQSwECFAMUAAAICACcloNdQ7636AMAAAABAAAACwAAAAAAAAAAAAAAgAEAAAAA77u/ZmlsZS50eHRQSwUGAAAAAAEAAQA5AAAALAAAAAAA','base64');
test('bounded ZIP dirhash matches Go and invalid archives fail closed',async t=>{
 const {mf,artifacts}=await workerFixture({entry:'test/provider-hash-worker.ts'}); t.after(()=>mf.dispose());
 await artifacts.put('fixture',fixture);
 let response=await mf.dispatchFetch('https://test/fixture'); assert.deepEqual(await response.json(),{h1:'h1:aiSQ3moYoiGeSyLvCz5igJbCCU4KtDxwy9mKwuWTuaM='});
 await artifacts.put('compressed',compressed); response=await mf.dispatchFetch('https://test/compressed'); assert.deepEqual(await response.json(),{h1:'h1:3GPp0/g4J1bup5L6EqWXSXAd8MINZBqz1qhqAJ58HXo='});
 await artifacts.put('bom',bom); response=await mf.dispatchFetch('https://test/bom'); assert.deepEqual(await response.json(),{h1:'h1:PoTZ04Ehzs5T3hIg7HpKFofL8eAbc453Vp9PILj/NJ0='});
 const corrupt=Buffer.from(fixture); const central=corrupt.indexOf(Buffer.from([0x50,0x4b,0x01,0x02])); corrupt[central+16]^=1; await artifacts.put('corrupt',corrupt); response=await mf.dispatchFetch('https://test/corrupt'); assert.deepEqual(await response.json(),{h1:null});
 await artifacts.put('broken',fixture.subarray(0,fixture.length-1)); response=await mf.dispatchFetch('https://test/broken'); assert.deepEqual(await response.json(),{h1:null});
});

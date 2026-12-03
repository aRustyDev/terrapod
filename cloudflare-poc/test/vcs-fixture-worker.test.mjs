import assert from 'node:assert/strict';
import {test} from 'node:test';
import {gunzipSync} from 'node:zlib';
import {build} from 'esbuild';
const b=await build({entryPoints:['src/vcs-fixture-worker.ts'],bundle:true,format:'esm',platform:'node',write:false});
const worker=(await import('data:text/javascript;base64,'+Buffer.from(b.outputFiles[0].text).toString('base64'))).default;
test('fixture archive contains root-level terraform and is scoped by token',async()=>{const url='https://gitlab.com/api/v4/projects/fixture%2Fterraform/repository/archive.tar.gz?sha=1111111111111111111111111111111111111111';assert.equal((await worker.fetch(new Request(url))).status,401);const r=await worker.fetch(new Request(url,{headers:{'private-token':'fixture-token'}}));assert.equal(r.status,200);const tar=gunzipSync(Buffer.from(await r.arrayBuffer()));assert.equal(tar.subarray(0,100).toString().replace(/\0.*$/s,''),'main.tf');assert.match(tar.toString(),/terraform_data/);});

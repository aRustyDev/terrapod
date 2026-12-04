import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { createHmac } from 'node:crypto';
const built=await build({entryPoints:['src/vcs-providers.ts'],bundle:true,format:'esm',platform:'node',write:false});
const {createVcsProvider,parseRepository,repositoryAllowed,verifyWebhook,normalizeWebhook}=await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].text).toString('base64'));
const sha='a'.repeat(40);
const connection={id:'vcs-1',provider:'gitlab',name:'fixture',server_url:'',status:'active',github_app_id:0,github_installation_id:0,allowed_repositories:['team/repo']};
test('repository origin and allowlist are enforced',()=>{assert.equal(parseRepository('https://gitlab.com/team/repo.git','gitlab'),'team/repo');assert.throws(()=>parseRepository('https://evil.test/team/repo','gitlab'));assert.equal(repositoryAllowed(connection,'team/repo'),true);assert.equal(repositoryAllowed(connection,'team/other'),false);});
test('fixture transport handles refs and fails closed on fork provenance',async()=>{const seen=[];const fixture={async fetch(req){seen.push(req.url); if(req.url.includes('merge_requests'))return Response.json([{iid:1,sha,source_branch:'x',target_branch:'main'}]);return Response.json({default_branch:'main'});}};const provider=createVcsProvider(connection,{credential:'fixture-token',webhookSecret:'s'},fixture);assert.equal(await provider.defaultBranch('team/repo'),'main');await assert.rejects(provider.openPullRequests('team/repo'),/source/);await assert.rejects(provider.defaultBranch('team/other'),{status:403});assert.equal(seen.length,2);});
test('webhook verifies exact body and normalizes provenance',async()=>{const payload=JSON.stringify({repository:{full_name:'team/repo'},ref:'refs/heads/main',after:sha});const signature='sha256='+createHmac('sha256','secret').update(payload).digest('hex');const req=new Request('https://fixture.test',{headers:{'x-hub-signature-256':signature}});assert.equal(await verifyWebhook('github','secret',req,payload),true);assert.equal(await verifyWebhook('github','secret',req,payload+' '),false);assert.deepEqual(normalizeWebhook('github','push',JSON.parse(payload)),{repo:'team/repo',kind:'push',ref:'refs/heads/main',sha});});
test('GitLab repository parser preserves nested group paths',()=>{
 assert.equal(parseRepository('https://gitlab.com/group/subgroup/terraform.git','gitlab'),'group/subgroup/terraform');
});

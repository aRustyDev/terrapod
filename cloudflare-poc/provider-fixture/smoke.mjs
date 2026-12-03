// Run only against an explicitly named isolated fixture deployment.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
const origin=process.env.TP_VCS_CONTROL_URL;
const token=process.env.TP_VCS_ADMIN_TOKEN;
const prefix=process.env.TP_FIXTURE_PREFIX;
if(!origin||!token||!/^terrapod-vcs-[0-9a-f]{8,12}$/.test(prefix||''))throw new Error('Set TP_VCS_CONTROL_URL, TP_VCS_ADMIN_TOKEN, and isolated TP_FIXTURE_PREFIX');
const url=new URL(origin);if(url.protocol!=='https:'||!url.hostname.includes(prefix))throw new Error('Control URL must use the isolated fixture hostname');
async function api(path,method='GET',data,auth=true){const r=await fetch(new URL(path,url),{method,headers:{...(auth?{authorization:`Bearer ${token}`}:{ }),'content-type':'application/vnd.api+json'},...(data===undefined?{}:{body:JSON.stringify(data)})});const text=await r.text();if(!r.ok)throw new Error(`${method} ${path}: ${r.status} ${text}`);return text?JSON.parse(text):null;}
const secret='fixture-webhook-secret-'+randomUUID();
const conn=await api('/api/v1/vcs-connections','POST',{data:{type:'vcs-connections',attributes:{name:'fixture-'+randomUUID(),provider:'gitlab',token:'fixture-token','webhook-secret':secret,'allowed-repositories':['fixture/terraform']}}});
const ws=await api('/api/tfe/v2/organizations/default/workspaces','POST',{data:{type:'workspaces',attributes:{name:'fixture-'+randomUUID(),'vcs-repo-url':'https://gitlab.com/fixture/terraform'},relationships:{'vcs-connection':{data:{type:'vcs-connections',id:conn.data.id}}}}});
await api('/api/v1/vcs-poll','POST',{});
const sha='1'.repeat(40);const event={object_kind:'push',project:{path_with_namespace:'fixture/terraform',web_url:'https://gitlab.com/fixture/terraform'},ref:'refs/heads/main',after:sha};
const send=()=>fetch(new URL('/api/v1/vcs-events/gitlab',url),{method:'POST',headers:{'content-type':'application/json','x-gitlab-event':'Push Hook','x-gitlab-token':secret,'x-gitlab-event-uuid':randomUUID()},body:JSON.stringify(event)});
const responses=await Promise.all([send(),send()]);for(const response of responses)assert(response.ok,`webhook ${response.status}: ${await response.text()}`);
const runs=await api(`/api/tfe/v2/workspaces/${encodeURIComponent(ws.data.id)}/runs`);assert(runs.data.some(run=>run.attributes['vcs-commit-sha']===sha),'expected a run pinned to the fixture commit');
console.log(JSON.stringify({workspace:ws.data.id,connection:conn.data.id,pinnedSha:sha,webhooks:responses.map(r=>r.status)}));

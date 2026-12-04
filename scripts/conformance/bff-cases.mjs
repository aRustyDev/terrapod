import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const expectedCommit = '9f90abaad84d50556ee3bcd705eb9569439b5f35';
const exec = promisify(execFile);
let cached;
async function loadProxy() {
 const source = process.env.TERRAPOD_BFF_SOURCE_DIR;
 if (!source) throw new Error('TERRAPOD_BFF_SOURCE_DIR must point to the pinned public checkout');
 if (cached?.source === source) return cached.proxy;
 const { stdout } = await exec('git', ['-C', source, 'rev-parse', 'HEAD']);
 if (stdout.trim() !== expectedCommit) throw new Error('BFF source checkout does not match the pinned commit');
 const { stdout: changes } = await exec('git', ['-C', source, 'status', '--porcelain', '--', 'web/src/lib/bff-proxy.ts']);
 if (changes.trim()) throw new Error('BFF proxy source has local changes');
 const ts = await readFile(join(source,'web/src/lib/bff-proxy.ts'), 'utf8');
 const js = stripTypeScriptTypes(ts, {mode:'strip'});
 const module = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
 cached = {source,proxy:module.proxy}; return module.proxy;
}
// Runner executes cases serially. API_URL is restored even on error.
async function through(fixture, path, options = {}, stripPrefix) {
 const proxy = await loadProxy(), prior = process.env.API_URL;
 process.env.API_URL = fixture.origin;
 try {
  const headers = new Headers(options.headers);
  if (options.auth) headers.set('authorization', `Bearer ${fixture.adminToken}`);
  const request = new Request('http://bff.fixture.invalid' + path, {method:options.method || 'GET', headers, body:options.body, signal:options.signal ?? AbortSignal.timeout(15000)});
  return await proxy(request, stripPrefix);
 } finally { if (prior === undefined) delete process.env.API_URL; else process.env.API_URL = prior; }
}
async function json(response) { try { return await response.json(); } catch { return null; } }
const shape = response => ({status:response.status, json:response.headers.get('content-type')?.includes('json') === true});
export const cases = [
 {id:'bff.discovery',title:'Web BFF discovery forwarding',evidence:'local',schema:{status:'number',json:'boolean',hasTfe:'boolean'},
  validateSource:x=>x.status===200 && x.json && x.hasTfe,
  async run(f) {const r = await through(f,'/.well-known/terraform.json'); const b = await json(r); return {...shape(r),hasTfe:typeof b?.['tfe.v2']==='string'};}},
 {id:'bff.discovery-rewrite',title:'Web BFF internal prefix stripping',evidence:'local',schema:{status:'number',json:'boolean',hasTfe:'boolean'},
  validateSource:x=>x.status===200 && x.json && x.hasTfe,
  async run(f) {const r = await through(f,'/internal/.well-known/terraform.json?probe=1',{},'/internal'); const b = await json(r); return {...shape(r),hasTfe:typeof b?.['tfe.v2']==='string'};}},
 {id:'bff.workspace-anonymous',title:'Web BFF anonymous workspace request',evidence:'local',schema:{status:'number',json:'boolean',hasErrors:'boolean'},
  validateSource:x=>x.status===401 && x.json && x.hasErrors,
  async run(f) {const r = await through(f,'/api/tfe/v2/organizations/default/workspaces?filter%5Bname%5D=fixture'); const b = await json(r); return {...shape(r),hasErrors:Array.isArray(b?.errors) || typeof b?.detail==='string'};}},
 {id:'bff.workspace-list',title:'Web BFF authenticated workspace request',evidence:'local',schema:{status:'number',json:'boolean',hasData:'boolean'},
  validateSource:x=>x.status===200 && x.json && x.hasData,
  async run(f) {const r = await through(f,'/api/tfe/v2/organizations/default/workspaces?page%5Bsize%5D=1',{auth:true}); const b = await json(r); return {...shape(r),hasData:Array.isArray(b?.data)};}},
];
async function readKeepalive(fixture, path) {
 const response = await through(fixture, path, {auth:true, headers:{accept:'text/event-stream'}});
 const stream = response.headers.get('content-type')?.startsWith('text/event-stream') === true;
 if (!stream || !response.body) {
  await response.body?.cancel();
  return {status:response.status, stream, keepalive:false};
 }
 const reader = response.body.getReader(), decoder = new TextDecoder();
 let data = '';
 try {
  while (data.length < 4096 && !data.includes('\n\n')) {
   const next = await reader.read();
   if (next.done) break;
   data += decoder.decode(next.value, {stream:true}).replaceAll('\r','');
  }
 } finally {
  await reader.cancel().catch(() => {});
 }
 return {status:response.status, stream, keepalive:data.startsWith(': keepalive')};
}

export const capabilityCases = [{
 id:'bff.sse', title:'Web BFF workspace event stream and reconnect', evidence:'local',
 schema:{status:'number',reconnectStatus:'number',stream:'boolean',keepalive:'boolean',reconnected:'boolean'},
 validateSource:v=>v.status===200 && v.reconnectStatus===200 && v.stream && v.keepalive && v.reconnected,
 isUnimplemented:(source,target)=>source.stream && source.reconnected &&
  target.status===404 && target.reconnectStatus===404 && !target.stream,
 async run(fixture) {
  const created = await through(fixture,'/api/tfe/v2/organizations/default/workspaces',{
   auth:true, method:'POST', headers:{'content-type':'application/vnd.api+json'},
   body:JSON.stringify({data:{type:'workspaces',attributes:{name:'conformance-'+randomUUID()}}}),
  });
  const data = await json(created);
  const id = data?.data?.id;
  if (created.status!==201 || typeof id!=='string') throw new Error('workspace setup failed');
  const path = '/api/terrapod/v1/workspaces/'+encodeURIComponent(id)+'/runs/events';
  const first = await readKeepalive(fixture,path), second = await readKeepalive(fixture,path);
  return {...first,reconnectStatus:second.status,reconnected:second.stream && second.keepalive};
 },
}];

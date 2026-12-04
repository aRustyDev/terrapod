import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);

// Normalization is solely for association; every registered spelling remains an entry.
function canonical(path) {
 return path.split('?')[0].replace(/\/$/, '')
  .replace(/^\/api\/v1(?=\/|$)/, '/api/terrapod/v1')
  .replace(/^\/api\/v2(?=\/|$)/, '/api/tfe/v2')
  .replace(/\$\{[^}]+\}|\{[^}]+\}/g, '{}');
}
function matches(a, b) {
 const x = canonical(a).split('/'), y = canonical(b).split('/');
 return x.length === y.length && x.every((v, i) => v === y[i] || v === '{}' || y[i] === '{}');
}
async function walk(root) {
 const out = [];
 async function visit(dir) { for (const e of await readdir(dir, {withFileTypes:true})) {
  const p = join(dir,e.name); if (e.isDirectory()) await visit(p); else if (e.isFile() && /\.(?:ts|tsx|js|jsx)$/.test(e.name)) out.push(p);
 } }
 await visit(root); return out.sort();
}
export async function routeInventory(sourceDir) {
 const sourceCommit = (await run('git', ['-C', sourceDir, 'rev-parse', 'HEAD'])).stdout.trim();
 if (sourceCommit !== '9f90abaad84d50556ee3bcd705eb9569439b5f35') throw new Error('inventory requires pinned source');
 const snapshot = 'services/tests/api/api_route_contract.json';
 const wire = 'services/tests/api/api_wire_contract.json';
 const docs = 'docs/tfe-cli-surface.md';
 const raw = JSON.parse(await readFile(join(sourceDir,snapshot),'utf8'));
 const wireContract = JSON.parse(await readFile(join(sourceDir,wire),'utf8'));
 const routes = raw.map(entry => {
  const [,method,path,query=''] = /^(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(entry) || [];
  if (!method || !path) throw new Error(`Invalid route snapshot entry: ${entry}`);
  return {method,path,query,canonicalPath:canonical(path),registered:true,sources:[snapshot],caseIds:[],coverage:'unexercised',references:[]};
 });
 const doc = await readFile(join(sourceDir,docs),'utf8');
 for (const [index,line] of doc.split('\n').entries()) {
  const m = /^\|\s*(GET|POST|PUT|PATCH|DELETE|HEAD)\s*\|\s*`([^`]+)`/.exec(line); if (!m) continue;
  const [,method,path] = m; const hits = routes.filter(r => r.method === method && matches(r.path,path));
  if (!hits.length) routes.push({method,path,canonicalPath:canonical(path),registered:false,sources:[docs],caseIds:[],coverage:'unexercised',references:[{source:docs,line:index+1,kind:'cli-surface',note:line.includes('NOT SERVED')?'not served': 'not found in route snapshot'}]});
  else for (const r of hits) { if (!r.sources.includes(docs)) r.sources.push(docs); r.references.push({source:docs,line:index+1,kind:'cli-surface'}); }
 }
 const unresolvedUiReferences = [];
 const files = [...await walk(join(sourceDir,'web/src')), join(sourceDir,'services/terrapod/runner/listener.py')];
 for (const file of files) {
  const kind = file.endsWith('listener.py') ? 'listener' : 'ui';
  const source = relative(sourceDir,file), lines = (await readFile(file,'utf8')).split('\n');
  for (const [i,line] of lines.entries()) {
   // Only quoted/template literal paths; matching is path-only because methods may be supplied elsewhere.
   for (const m of line.matchAll(/(?:["'`])((?:\/api\/(?:terrapod\/v1|tfe\/v2|v1|v2)\/)[^"'`\s]*)["'`]/g)) {
    const path = m[1].split('?')[0].replace(/\/+$/, '');
    const ref = {source,line:i+1,path,kind,association:'path-only'};
    const hits = routes.filter(r => r.registered && matches(r.path,path));
    if (hits.length) for (const r of hits) r.references.push(ref);
    else if (kind === 'ui') unresolvedUiReferences.push(ref);
   }
  }
 }
 const links = [
  ['GET', '/api/v1/workspaces', 'browser.workspace-navigation'],
  ['GET', '/api/terrapod/v1/workspace-events', 'browser.workspace-event-reconnect'],
  ['GET', '/api/terrapod/v1/auth/providers', 'browser.local-login'],
  ['POST', '/api/terrapod/v1/auth/local/authorize', 'browser.pkce-callback'],
  ['POST', '/api/terrapod/v1/auth/token', 'browser.pkce-callback'],
  ['GET', '/api/tfe/v2/workspaces/{}', 'workspace.alias-by-id'],
  ['GET', '/api/v2/organizations/default/workspaces/{}', 'workspace.legacy-api-alias'],
  ['GET', '/api/tfe/v2/organizations/default/workspaces', 'workspace.pagination'],
  ['POST', '/api/tfe/v2/organizations/default/workspaces', 'workspace.malformed-create'],
  ['GET', '/api/tfe/v2/organizations/default/workspaces/{}', 'workspace.missing-read'],
  ['POST', '/api/tfe/v2/workspaces/{}/actions/lock', 'workspace.lock-unlock'],
  ['POST', '/api/tfe/v2/workspaces/{}/actions/unlock', 'workspace.lock-unlock'],
  ['GET', '/api/terrapod/v1/workspaces/{}/runs/events', 'bff.sse'],
  ['POST', '/api/terrapod/v1/agent-pools/{}/tokens', 'listener.join-token'],
  ['POST', '/api/terrapod/v1/agent-pools/join', 'listener.join-heartbeat'],
  ['POST', '/api/terrapod/v1/listeners/{}/heartbeat', 'listener.join-heartbeat'],
  ['POST', '/api/tfe/v2/runs/{}/actions/cancel', 'run.configured-cancellation'],
 ];
 for (const r of routes) {
  const path = r.path.replace(/\{[^}]+\}/g, '{}');
  for (const [method, route, id] of links) if (r.method === method && path === route) r.caseIds.push(id);
  r.id = 'route-' + createHash('sha256').update([r.method,r.path,r.query ?? ''].join(' ')).digest('hex').slice(0,12);
  if (r.method === 'GET' && r.path === '/.well-known/terraform.json') r.caseIds.push('discovery.get');
  if (r.method === 'GET' && r.path === '/api/tfe/v2/organizations/default/workspaces/{workspace_name}') r.caseIds.push('workspace.authenticated-read');
  if (r.method === 'GET' && r.path === '/api/tfe/v2/organizations/default/workspaces') r.caseIds.push('workspace.anonymous-read');
  if (r.caseIds.length) r.coverage = 'linked';
 }
 // Retain the pinned listener wire contract as evidence without claiming route coverage.
 for (const r of routes.filter(r => r.references.some(ref => ref.kind === 'listener'))) r.sources.push(wire);
 return {sourceCommit,routes,unresolvedUiReferences,wireContract};
}

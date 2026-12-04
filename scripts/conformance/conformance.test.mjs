import { mkdtemp, copyFile, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
const dir = await mkdtemp(join(tmpdir(), 'conformance-test-'));
const here = dirname(fileURLToPath(import.meta.url));
try {
  await copyFile(join(here, 'conformance.mjs'), join(dir, 'conformance.mjs'));
  const fixture = `
import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
async function start(opts) { const target = !!opts.candidateDir;
 globalThis.fetch = async (url, options) => {
 if (process.env.TERMINATION_PROBE) { console.log('fixture case started'); await delay(500); }
 let status=200, body; const path=new URL(url).pathname;
 if (path === '/.well-known/terraform.json') body={'tfe.v2':'/api/tfe/v2/'};
 else if (!options.headers.authorization) { status=target && process.env.MUTATE ? 403 : 401; body={errors:[{secret:'LEAK-ME'}]}; }
 else if (options.method === 'POST') { status=201; const name=JSON.parse(options.body).data.attributes.name; body={data:{type:'workspaces',id:'secret-id',attributes:{name}}}; }
 else { const name=decodeURIComponent(path.split('/').pop()); body={data:{type:'workspaces',id:'secret-id',attributes:{name, secret:'LEAK-ME'}}}; }
 return new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
 }; return {origin:'http://localhost',adminToken:'LEAK-ME',fingerprint:target ? 'sha256:' + 'b'.repeat(64) : '9f90abaad84d50556ee3bcd705eb9569439b5f35',close:async()=>{if(process.env.TERMINATION_PROBE) await writeFile(process.env.TERMINATION_PROBE, 'closed');}}; }
export const startUpstream=start; export const startTarget=start;`;
  await writeFile(join(dir,'fixture-upstream.mjs'), fixture);
  await writeFile(join(dir,'fixture-target.mjs'), fixture);
  const run = (...args) => spawnSync(process.execPath, [join(dir,'conformance.mjs'), ...args], { encoding:'utf8', env:process.env });
  const capture = join(dir,'capture.json'), json = join(dir,'report.json'), md = join(dir,'report.md');
  assert.equal(run('inventory').status, 0);
  const cap = run('capture','--source-dir',dir,'--out',capture); assert.equal(cap.status, 0, cap.stderr);
  assert.equal(run('compare','--capture',capture,'--candidate-dir',dir,'--json',json,'--markdown',md).status, 0);
  for (const file of [capture,json,md]) assert(!((await readFile(file,'utf8')).includes('LEAK-ME')));
  process.env.MUTATE='1';
  assert.equal(run('compare','--capture',capture,'--candidate-dir',dir,'--json',json,'--markdown',md).status, 1);
  assert.equal(JSON.parse(await readFile(json,'utf8')).result,'fail');
  const altered=JSON.parse(await readFile(capture,'utf8')); altered.observations[0].value.status=500; await writeFile(capture, JSON.stringify(altered));
  assert.equal(run('compare','--capture',capture,'--candidate-dir',dir,'--json',json,'--markdown',md).status, 2);
  await writeFile(join(dir,'cases.mjs'), "import './missing.mjs'; export const cases = [];");
  assert.equal(run('inventory').status, 2);
  await writeFile(join(dir,'cases.mjs'), "export const cases = [];");
  const selected = run('inventory','--case','workspace.authenticated-read');
  assert.equal(selected.status, 0);
  assert.equal(JSON.parse(selected.stdout).cases.length, 1);
  const marker = join(dir, 'fixture-closed');
  const interruptedCapture = join(dir, 'interrupted.json');
  const child = spawn(process.execPath, [join(dir, 'conformance.mjs'), 'capture',
    '--case', 'discovery.get', '--source-dir', dir, '--out', interruptedCapture], {
    env: { ...process.env, TERMINATION_PROBE: marker },
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5000,
  });
  child.stdout.once('data', () => { child.kill('SIGTERM'); });
  const [code, signal] = await once(child, 'exit');
  assert.equal(code, 143);
  assert.equal(signal, null);
  assert.equal(await readFile(marker, 'utf8'), 'closed');
  await assert.rejects(readFile(interruptedCapture), { code: 'ENOENT' });
} finally { await rm(dir,{recursive:true,force:true}); }

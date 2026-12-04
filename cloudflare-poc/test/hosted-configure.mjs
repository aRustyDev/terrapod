import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile), digest = s => createHash('sha256').update(s).digest('hex');
const random = () => randomBytes(32).toString('hex');
const canonical = value => JSON.stringify(value, (key, item) => item && typeof item === 'object' && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a],[b]) => a.localeCompare(b))) : item);
async function main() {
  const [path] = process.argv.slice(2), prefix = process.env.TP_SOPS_FIXTURE_PREFIX ?? '', sub = process.env.TP_SOPS_FIXTURE_SUBDOMAIN ?? '';
  assert.match(prefix, /^terrapod-sops-[a-f0-9]{8,20}$/); assert.match(sub, /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
  assert.ok(path && process.env.TP_SOPS_BIN, 'Supply private control secrets JSON and TP_SOPS_BIN');
  const info = await stat(path); assert.ok(info.isFile() && !(info.mode & 0o077), 'Secrets file must be private');
  const { ADMIN_TOKEN: admin, CONFIGURE_LISTENER_TOKEN: listener } = JSON.parse(await readFile(path, 'utf8'));
  assert.ok(admin?.length >= 32 && listener?.length >= 32);
  const origin = `https://${prefix}-control.${sub}.workers.dev`, dir = await mkdtemp(join(tmpdir(), 'terrapod-configure-smoke-'));
  const canaries = [];
  async function request(route, { method = 'GET', body, token = admin, headers = {} } = {}) {
    const url = new URL(route, origin); assert.equal(url.origin, origin);
    const h = new Headers(headers); if (token) h.set('authorization', 'Bearer ' + token);
    if (body !== undefined) h.set('content-type', 'application/json');
    return fetch(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(30000) });
  }
  async function expect(route, expected, opts) {
    const r = await request(route, opts); if (r.status !== expected) { await r.body?.cancel(); throw Error(`${route.split('?')[0]} returned ${r.status}, expected ${expected}`); } return r;
  }
  async function data(route, status, opts) { return (await (await expect(route, status, opts)).json().catch(() => { throw Error('Invalid fixture API response JSON'); })).data; }
  async function workspace() { return data('/api/tfe/v2/organizations/default/workspaces', 201, {method:'POST',body:{data:{attributes:{name:'configure-'+randomBytes(8).toString('hex'),'execution-mode':'remote'}}}}); }
  try {
    const recipient = (await (await expect('/api/v1/secrets/recipient', 200)).json()).recipient;
    assert.match(recipient, /^age1[a-z0-9]{58}$/);
    const ws = await workspace(), values = { key: random(), password: random(), become: random(), vault: random(), vaultValue: random() }; canaries.push(...Object.values(values));
    async function store(w, name, delivery, value) {
      const file = join(dir, randomBytes(8).toString('hex') + '.json'); await writeFile(file, JSON.stringify(value), {mode:0o600,flag:'wx'});
      try {
        const {stdout: document} = await exec(process.env.TP_SOPS_BIN, ['--encrypt','--age',recipient,file], {env:{HOME:dir,PATH:process.env.PATH},timeout:30000,maxBuffer:65536});
        for (const c of canaries) assert.ok(!document.includes(c), 'Ciphertext contains a canary');
        return await data(`/api/v1/workspaces/${w.id}/secret-versions`,201,{method:'POST',body:{name,delivery,document}});
      } finally { await rm(file,{force:true}); }
    }
    const payload = v => ({ansible_machine_auth:{fixture:{private_key:v.key,password:v.password,become_password:v.become}},ansible_vault_auth:{fixture:{password:v.vault}}});
    const version = await store(ws, 'configure', 'configure-credentials', payload(values));
    const replacement = {key:random(), password:random(), become:random(), vault:random()}; canaries.push(...Object.values(replacement));
    await store(ws, 'configure', 'configure-credentials', payload(replacement));
    const vaultFile = join(dir,'vault-password'); await writeFile(vaultFile, values.vault+'\n',{mode:0o600});
    const encrypted = await new Promise((resolve, reject) => {
      const child = spawn('ansible-vault',['encrypt_string','--vault-id',`fixture@${vaultFile}`,'--stdin-name','fixture_vault_value'],{stdio:['pipe','pipe','ignore'],env:{...process.env,HOME:dir,ANSIBLE_LOCAL_TEMP:dir}});
      let output = ''; child.stdout.setEncoding('utf8'); child.stdout.on('data', chunk => { output += chunk; });
      child.once('error', () => reject(Error('ansible-vault unavailable')));
      child.once('exit', code => code === 0 ? resolve(output) : reject(Error('ansible-vault encryption failed')));
      child.stdin.end(values.vaultValue);
    });
    assert.ok(!encrypted.includes(values.vaultValue), 'Vault value was not encrypted');
    const playbook = `- hosts: localhost\n  gather_facts: false\n  vars:\n${encrypted.split('\n').map(line => '    '+line).join('\n')}\n  tasks:\n    - ansible.builtin.assert:\n        that:\n          - (ansible_password | hash('sha256')) == '${digest(values.password)}'\n          - (ansible_become_password | hash('sha256')) == '${digest(values.become)}'\n          - (lookup('ansible.builtin.file', ansible_ssh_private_key_file) | hash('sha256')) == '${digest(values.key)}'\n          - (fixture_vault_value | hash('sha256')) == '${digest(values.vaultValue)}'\n      no_log: true\n    - ansible.builtin.debug:\n        msg: '{{ ansible_password }}'\n`;
    const inventory = {all:{hosts:{localhost:{ansible_connection:'local',ansible_ssh_private_key_file:'${terrapod:fixture.private_key}',ansible_password:'${terrapod:fixture.password}',ansible_become_password:'${terrapod:fixture.become_password}'}}}};
    const input = {'secret-version':version.id,playbook,inventory};
    for (const delivery of ['plan-env','apply-env']) {
      const bad = await store(ws, delivery, delivery, {CLOUDFLARE_API_TOKEN:random()});
      await expect(`/api/v1/workspaces/${ws.id}/configure-runs`,409,{method:'POST',body:{...input,'secret-version':bad.id}});
    }
    for (const binding of ['plan-secret', 'apply-secret']) {
      await expect(`/api/v1/workspaces/${ws.id}/managed-runs`, 409, {
        method: 'POST',
        body: { configuration: 'resource "terraform_data" "denied" { input = "fixture" }', [binding]: version.id },
      });
    }
    const run = await data(`/api/v1/workspaces/${ws.id}/configure-runs`,201,{method:'POST',body:input});
    async function wait(id, target, pending = ['queued','running']) {
      const deadline = Date.now()+360000;
      while (Date.now()<deadline) { const item = await data(`/api/v1/configure-runs/${id}`,200); const serialized=JSON.stringify(item); for (const c of canaries) assert.ok(!serialized.includes(c),'Run response contains canary'); if(item.attributes.status===target) return; assert.ok(pending.includes(item.attributes.status),'Unexpected run status'); await delay(2000); } throw Error('Timed out waiting for '+target);
    }
    await wait(run.id,'succeeded');
    async function privateRun(w) { w ??= await workspace(); const v=await store(w,'configure','configure-credentials',payload(values)); return data(`/api/v1/workspaces/${w.id}/configure-runs`,201,{method:'POST',body:{...input,'secret-version':v.id,execution:'private'}}); }
    async function claim(id) {
      const deadline=Date.now()+90000; while(Date.now()<deadline) { const r=await request('/internal/configure/claim',{method:'POST',token:listener,headers:{'x-terrapod-run':id}}); if(r.status===200) return r.json(); assert.equal(r.status,204); await delay(1000); } throw Error('Private claim timed out');
    }
    async function fenced(id, token) { for(const route of ['config','secrets','liveness','complete']) { const opts=route==='complete'?{method:'POST',token,body:{status:'succeeded'}}:{token}; const r=await request(`/internal/configure/runs/${id}/${route}`,opts); const response=JSON.stringify([...r.headers])+await r.text(); assert.ok([401,403].includes(r.status),`${route} accepted inactive lease`); assert.ok(!canaries.some(c=>response.includes(c)) && !response.includes(token), 'Denied response contains fixture credential'); } }
    const replacementWorkspace=await workspace();
    const canceled=await privateRun(replacementWorkspace), canceledLease=await claim(canceled.id); await expect(`/internal/configure/runs/${canceled.id}/liveness`,204,{token:canceledLease.token}); await expect(`/api/v1/configure-runs/${canceled.id}/actions/cancel`,200,{method:'POST'}); await fenced(canceled.id,canceledLease.token);
    // Configure leases are terminal after cancellation or expiry; replacement means a new run on the same workspace.
    const replacementRun=await privateRun(replacementWorkspace), replacementLease=await claim(replacementRun.id);
    await expect(`/internal/configure/runs/${replacementRun.id}/liveness`,204,{token:replacementLease.token});
    await fenced(canceled.id,canceledLease.token); await fenced(replacementRun.id,canceledLease.token);
    await expect(`/internal/configure/runs/${replacementRun.id}/liveness`,204,{token:replacementLease.token});
    await expect(`/api/v1/configure-runs/${replacementRun.id}/actions/cancel`,200,{method:'POST'});
    let sameRunReplacement;
    if (process.env.TP_CONFIGURE_REPLACE_CAS_COMMAND) {
      const w=await workspace(), oldRun=await privateRun(w), oldLease=await claim(oldRun.id);
      const newToken=`configurelease.${oldRun.id}.${randomUUID()}${randomUUID()}`, newNonce=randomUUID();
      const cas={sql:`UPDATE configure_runs SET lease_hash=?, lease_nonce=?, updated_at=unixepoch()
        WHERE id=? AND workspace_id=? AND execution='private' AND status='running' AND lease_hash=?
        AND lease_expires>unixepoch() AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id=configure_runs.workspace_id
          AND w.deleted_at IS NULL AND w.lock_owner='configure:' || configure_runs.id AND w.fence=configure_runs.fence)
        RETURNING id`,params:[digest(newToken),newNonce,oldRun.id,w.id,digest(oldLease.token)]};
      const casFile=join(dir,'replacement-cas.json'); await writeFile(casFile,JSON.stringify(cas),{mode:0o600,flag:'wx'});
      try {
        // The injected command reads the private SQL/parameter file and returns {rows:[{id}]}.
        let result; try { result=await exec(process.env.TP_CONFIGURE_REPLACE_CAS_COMMAND,[casFile],{timeout:30000,maxBuffer:65536}); } catch { throw Error('Replacement CAS command failed'); }
        let parsed; try { parsed=JSON.parse(result.stdout); } catch { throw Error('Replacement CAS returned invalid output'); }
        assert.ok(parsed && Array.isArray(parsed.rows) && parsed.rows.length===1 && parsed.rows[0]?.id===oldRun.id && Object.keys(parsed).length===1 && Object.keys(parsed.rows[0]).length===1, 'Replacement CAS did not update exactly the fixture run');
      } finally { await rm(casFile,{force:true}); }
      await expect(`/internal/configure/runs/${oldRun.id}/liveness`,204,{token:newToken});
      await fenced(oldRun.id,oldLease.token);
      await expect(`/internal/configure/runs/${oldRun.id}/liveness`,204,{token:newToken});
      const delivered=await expect(`/internal/configure/runs/${oldRun.id}/secrets`,200,{token:newToken});
      assert.ok(delivered.headers.get('cache-control')==='no-store', 'Replacement response cache policy mismatch');
      assert.ok(delivered.headers.get('x-terrapod-secret-delivery')==='configure-credentials', 'Replacement response delivery type mismatch');
      let deliveredPayload; try { deliveredPayload=await delivered.json(); } catch { throw Error('Replacement delivery returned invalid JSON'); }
      assert.ok(canonical(deliveredPayload)===canonical(payload(values)), 'Replacement delivery payload mismatch');
      await expect(`/api/v1/configure-runs/${oldRun.id}/actions/cancel`,200,{method:'POST'});
      sameRunReplacement=oldRun.id;
    }
    const expired=await privateRun(), expiredLease=await claim(expired.id); await expect(`/internal/configure/runs/${expired.id}/liveness`,204,{token:expiredLease.token}); await delay(22000); await fenced(expired.id,expiredLease.token); await wait(expired.id,'failed');
    let privateRunnerId;
    if(process.env.TP_CONFIGURE_PRIVATE_IMAGE) {
      const local=await privateRun(); const child=spawn('docker',['run','--rm','--platform','linux/amd64','-e','TP_CONTROL_URL','-e','TP_CONFIGURE_RUNNER_TOKEN',process.env.TP_CONFIGURE_PRIVATE_IMAGE],{env:{...process.env,TP_CONTROL_URL:origin,TP_CONFIGURE_RUNNER_TOKEN:listener},stdio:'ignore'});
      const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve)}); assert.equal(code,0,'Private runner container failed'); await wait(local.id,'succeeded'); privateRunnerId = local.id;
    }
    if (process.env.TP_CONFIGURE_CANARY_FILE) await writeFile(process.env.TP_CONFIGURE_CANARY_FILE, JSON.stringify(canaries), {mode:0o600,flag:'wx'});
    console.log(JSON.stringify({check:'hosted-configure',status:'passed',workspace:ws.id,run:run.id,privateCancel:canceled.id,privateReplacement:replacementRun.id,sameRunReplacement,privateExpiry:expired.id,secretVersion:version.id,privateRunnerId,privateContainer:!!process.env.TP_CONFIGURE_PRIVATE_IMAGE}));
  } finally { await rm(dir,{recursive:true,force:true}); }
}
main().catch(error=>{console.error('Hosted configure fixture failed:',error.message);process.exitCode=1;});

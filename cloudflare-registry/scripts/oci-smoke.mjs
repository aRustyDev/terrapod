#!/usr/bin/env node
// Hosted OCI smoke: run `begin`, restart the Worker, then run `resume`.
// Usage: node oci-smoke.mjs ORIGIN CREDENTIALS.json skopeo
//        node oci-smoke.mjs ORIGIN CREDENTIALS.json begin CHECKPOINT.json
//        node oci-smoke.mjs ORIGIN CREDENTIALS.json resume CHECKPOINT.json
// The credential file must contain {"tokens":{"publisher":"..."}}.
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { gzipSync } from 'node:zlib';

const [originArg, credentialFile, command, checkpointArg] = process.argv.slice(2);
if (!originArg || !credentialFile || !['skopeo', 'begin', 'resume'].includes(command) || (command !== 'skopeo' && !checkpointArg)) {
  console.error('Usage: node oci-smoke.mjs ORIGIN CREDENTIALS.json skopeo | begin CHECKPOINT.json | resume CHECKPOINT.json');
  process.exit(2);
}
const base = new URL(originArg);
if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.pathname !== '/' || base.search || base.hash) throw new Error('ORIGIN must be an HTTP(S) origin without a path or credentials');
const origin = base.origin;
const credentials = JSON.parse(await readFile(credentialFile, 'utf8'));
const token = credentials?.tokens?.publisher;
if (typeof token !== 'string' || !token || token.includes('\n') || token.includes('\r')) throw new Error('credentials.tokens.publisher is required');
const auth = `Basic ${Buffer.from(`any:${token}`).toString('base64')}`;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const tag = () => randomBytes(12).toString('hex');
const chunkSize = 8 * 1024 * 1024;
const total = 256 * 1024 * 1024;
const chunk = Buffer.alloc(chunkSize, 0x5a);
const digest = (() => { const h = createHash('sha256'); for (let i = 0; i < total / chunkSize; i++) h.update(chunk); return `sha256:${h.digest('hex')}`; })();
function sameOrigin(value) {
  const url = new URL(value, origin);
  if (url.origin !== origin || url.username || url.password) throw new Error('Registry returned a cross-origin location');
  return url;
}
async function request(path, options = {}) {
  return fetch(sameOrigin(path), { ...options, redirect:'manual', headers: { authorization: auth, ...options.headers } });
}
async function expect(response, status, label) {
  if (response.status !== status) throw new Error(`${label}: expected HTTP ${status}, received ${response.status}: ${(await response.text()).slice(0, 500)}`);
  return response;
}
async function save(path, state) {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  await rename(temporary, path);
}
async function sendTo(state, end, path) {
  const location = sameOrigin(state.location);
  const status = await expect(await request(location), 204, 'upload status');
  const range = /^0-(\d+)$/.exec(status.headers.get('range') || '');
  if (!range) throw new Error('Upload status has no valid Range');
  // The OCI empty range is also 0-0. Our checkpoint disambiguates it from one byte.
  let offset = Number(range[1]) === 0 && state.offset === 0 ? 0 : Number(range[1]) + 1;
  if (!Number.isSafeInteger(offset) || offset < state.offset || offset > total || offset % chunkSize) throw new Error(`Unexpected server offset ${offset}`);
  state.offset = offset; await save(path, state);
  while (offset < end) {
    const response = await expect(await request(location, { method:'PATCH', body:chunk, headers:{'Content-Type':'application/octet-stream','Content-Range':`${offset}-${offset + chunk.length - 1}`} }), 202, 'upload chunk');
    const next = response.headers.get('location');
    if (next) state.location = sameOrigin(next).pathname + sameOrigin(next).search;
    offset += chunk.length; state.offset = offset;
    await save(path, state);
    console.log(`Uploaded ${offset / (1024 * 1024)} / 256 MiB`);
  }
}
async function run(program, args) {
  await new Promise((resolveRun, reject) => {
    const child = spawn(program, args, { stdio:['ignore','inherit','inherit'] });
    child.on('error', reject); child.on('exit', (code, signal) => code === 0 ? resolveRun() : reject(new Error(`${program} failed (${signal || code})`)));
  });
}
function tarFile(name, content) {
  const header = Buffer.alloc(512); header.write(name, 0, 100, 'utf8');
  const oct = (offset, width, value) => header.write(value.toString(8).padStart(width - 1, '0') + '\0', offset, width, 'ascii');
  oct(100,8,0o644); oct(108,8,0); oct(116,8,0); oct(124,12,content.length); oct(136,12,0);
  header.fill(0x20,148,156); header[156] = 48; header.write('ustar\0',257,6,'ascii'); header.write('00',263,2,'ascii');
  oct(148,8,header.reduce((sum, byte) => sum + byte, 0));
  return Buffer.concat([header, content, Buffer.alloc((512 - content.length % 512) % 512), Buffer.alloc(1024)]);
}
async function skopeoSmoke() {
  const temporary = await mkdtemp(join(tmpdir(), 'terrapod-oci-smoke-'));
  try {
    const layout = join(temporary,'source'); const pulled = join(temporary,'pulled'); const blobs = join(layout,'blobs','sha256');
    await mkdir(blobs,{recursive:true});
    const layer = tarFile('hello.txt', Buffer.from('TerraPod OCI smoke test\n'));
    const compressed = gzipSync(layer, { mtime:0 });
    const config = Buffer.from(JSON.stringify({architecture:'amd64',os:'linux',rootfs:{type:'layers',diff_ids:[`sha256:${sha(layer)}`]},config:{},history:[{created_by:'oci smoke'}]}));
    const descriptor = (mediaType, bytes) => ({mediaType,digest:`sha256:${sha(bytes)}`,size:bytes.length});
    const manifest = Buffer.from(JSON.stringify({schemaVersion:2,mediaType:'application/vnd.oci.image.manifest.v1+json',config:descriptor('application/vnd.oci.image.config.v1+json',config),layers:[descriptor('application/vnd.oci.image.layer.v1.tar+gzip',compressed)]}));
    for (const bytes of [config,compressed,manifest]) await writeFile(join(blobs,sha(bytes)),bytes);
    await writeFile(join(layout,'oci-layout'), JSON.stringify({imageLayoutVersion:'1.0.0'}));
    await writeFile(join(layout,'index.json'), JSON.stringify({schemaVersion:2,manifests:[{...descriptor('application/vnd.oci.image.manifest.v1+json',manifest),annotations:{'org.opencontainers.image.ref.name':'smoke'}}]}));
    const authfile = join(temporary,'auth.json');
    await writeFile(authfile, JSON.stringify({auths:{[base.host]:{auth:Buffer.from(`any:${token}`).toString('base64')}}}), {mode:0o600});
    const repo = `smoke/skopeo-${tag()}`; const target = `docker://${base.host}/${repo}:smoke`;
    const tls = base.protocol === 'http:' ? ['--dest-tls-verify=false'] : [];
    await run('skopeo',['copy','--preserve-digests','--authfile',authfile,...tls,`oci:${layout}:smoke`,target]);
    const expected = `sha256:${sha(manifest)}`;
    const head = await expect(await request(`/v2/${repo}/manifests/smoke`,{method:'HEAD'}),200,'manifest HEAD');
    if (head.headers.get('docker-content-digest') !== expected) throw new Error('Registry manifest digest differs from source OCI layout');
    const srcTls = base.protocol === 'http:' ? ['--src-tls-verify=false'] : [];
    await run('skopeo',['copy','--preserve-digests','--authfile',authfile,...srcTls,target,`oci:${pulled}:smoke`]);
    const pulledIndex = JSON.parse(await readFile(join(pulled,'index.json'),'utf8'));
    if (pulledIndex.manifests?.[0]?.digest !== expected || sha(await readFile(join(pulled,'blobs','sha256',sha(manifest)))) !== sha(manifest)) throw new Error('Pulled manifest digest differs from source');
    console.log(`Skopeo push and pull passed: ${repo}:smoke ${expected}`);
  } finally { await rm(temporary,{recursive:true,force:true}); }
}
if (command === 'skopeo') {
  await skopeoSmoke();
} else if (command === 'begin') {
  const path = resolve(checkpointArg); const repo = `smoke/restart-${tag()}`;
  // Refuse to replace a checkpoint belonging to an existing upload.
  await writeFile(path, '{}\n', {flag:'wx',mode:0o600});
  const opened = await expect(await request(`/v2/${repo}/blobs/uploads/`,{method:'POST'}),202,'start upload');
  const loc = sameOrigin(opened.headers.get('location'));
  const state = {version:1,origin,repo,location:loc.pathname + loc.search,offset:0,size:total,digest};
  await save(path,state); await sendTo(state,total/2,path);
  console.log(`Checkpoint saved to ${path}. Restart the Worker, then run resume.`);
} else {
  const path = resolve(checkpointArg); const state = JSON.parse(await readFile(path,'utf8'));
  if (state.version !== 1 || state.origin !== origin || state.size !== total || state.digest !== digest || !/^smoke\/restart-[a-f0-9]{24}$/.test(state.repo) || typeof state.location !== 'string' || !Number.isSafeInteger(state.offset)) throw new Error('Invalid or incompatible checkpoint');
  await sendTo(state,total,path);
  const url = sameOrigin(state.location); url.searchParams.set('digest',digest);
  await expect(await request(url,{method:'PUT'}),201,'complete upload');
  const blob = `/v2/${state.repo}/blobs/${digest}`;
  const head = await expect(await request(blob,{method:'HEAD'}),200,'blob HEAD');
  if (head.headers.get('content-length') !== String(total) || head.headers.get('docker-content-digest') !== digest) throw new Error('Blob HEAD metadata mismatch');
  const redirect = await expect(await request(blob),307,'blob GET');
  const location = sameOrigin(redirect.headers.get('location'));
  const download = await expect(await fetch(location,{redirect:'manual'}),200,'blob download');
  const hash = createHash('sha256'); let size = 0;
  for await (const data of download.body) { size += data.length; hash.update(data); }
  if (size !== total || `sha256:${hash.digest('hex')}` !== digest) throw new Error('Downloaded blob failed size or digest verification');
  state.complete = true; await save(path,state);
  console.log(`Resumed and verified ${total} bytes: ${state.repo} ${digest}`);
}

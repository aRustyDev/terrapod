#!/usr/bin/env node
// Synthetic, isolated provider publish/download smoke. Creates and removes its
// registry records. The zip is intentionally not an executable Terraform provider.
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import * as openpgp from 'openpgp';

const execFile = promisify(execFileCallback);
const [originArgument, credentialsPath] = process.argv.slice(2);
if (!originArgument || !credentialsPath || process.argv.length !== 4) {
  console.error('Usage: node scripts/provider-smoke.mjs <registry-origin> <operator-json>');
  process.exit(2);
}
const origin = new URL(originArgument);
if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) throw new Error('Registry must be an HTTP(S) origin');
const operator = JSON.parse(await readFile(credentialsPath, 'utf8'));
for (const role of ['admin', 'publisher', 'reader']) if (typeof operator.tokens?.[role] !== 'string' || !operator.tokens[role]) throw new Error(`Missing tokens.${role}`);
const url = path => new URL(path, origin).href;
const headers = role => ({ authorization: `Bearer ${operator.tokens[role]}` });
async function call(path, { role = 'reader', method = 'GET', body, expected = 200, contentType } = {}) {
  const response = await fetch(url(path), { method, body, headers: { ...headers(role), ...(contentType ? { 'content-type': contentType } : {}) }, redirect: 'manual' });
  if (response.status !== expected) throw new Error(`${method} ${path} returned ${response.status}, expected ${expected}`);
  return response;
}
const tmp = await mkdtemp(join(tmpdir(), 'terrapod-provider-smoke-'));
const name = `smoke${randomBytes(8).toString('hex')}`, version = '1.0.0', os = 'linux', arch = 'amd64';
const filename = `terraform-provider-${name}_${version}_${os}_${arch}.zip`;
let keyId, providerCreated = false;
try {
  const discovery = await (await call('/.well-known/terraform.json')).json();
  if (typeof discovery['providers.v1'] !== 'string') throw new Error('Discovery omits providers.v1');
  const registry = new URL(discovery['providers.v1'], origin);
  if (registry.origin !== origin.origin) throw new Error('Provider discovery points outside registry origin');
  const { privateKey, publicKey } = await openpgp.generateKey({ type:'ecc', curve:'curve25519', userIDs:[{ name:'Terrapod smoke test' }] });
  const keyResponse = await call('/api/v1/gpg-keys', { role:'admin', method:'POST', expected:201, contentType:'application/json', body:JSON.stringify({data:{type:'gpg-keys',attributes:{namespace:'default','ascii-armor':publicKey}}}) });
  keyId = (await keyResponse.json()).data.id;
  await call('/api/v1/registry-providers', { role:'publisher', method:'POST', expected:201, contentType:'application/json', body:JSON.stringify({data:{type:'registry-providers',attributes:{name,labels:{team:'registry'}}}}) });
  providerCreated = true;
  const member = `terraform-provider-${name}_v${version}`;
  await writeFile(join(tmp, member), 'synthetic provider fixture; not executable\n');
  await execFile('zip', ['-q', filename, member], { cwd:tmp });
  const archive = await readFile(join(tmp, filename));
  const sha = createHash('sha256').update(archive).digest('hex');
  const manifest = `${sha}  ${filename}\n`;
  const signature = await openpgp.sign({ message:await openpgp.createMessage({binary:new TextEncoder().encode(manifest)}), signingKeys:await openpgp.readPrivateKey({armoredKey:privateKey}), detached:true });
  const base = `/api/v1/registry-providers/private/default/${name}/versions/${version}`;
  await call(`${base}/shasums`, {role:'publisher',method:'PUT',body:manifest});
  await call(`${base}/shasums.sig`, {role:'publisher',method:'PUT',body:signature});
  await call(`${base}/platforms/${os}/${arch}`, {role:'publisher',method:'PUT',body:archive});
  const cliBase = registry.pathname.replace(/\/$/, '');
  const versions = await (await call(`${cliBase}/default/${name}/versions`)).json();
  if (!versions.versions?.some(v => v.version === version && v.platforms?.some(p => p.os === os && p.arch === arch))) throw new Error('Published platform missing from versions');
  const metadata = await (await call(`${cliBase}/default/${name}/${version}/download/${os}/${arch}`)).json();
  if (metadata.filename !== filename || metadata.shasum !== sha || !metadata.signing_keys?.gpg_public_keys?.length) throw new Error('Invalid provider download metadata');
  for (const key of ['download_url','shasums_url','shasums_signature_url']) if (new URL(metadata[key]).origin !== origin.origin) throw new Error(`${key} points outside registry origin`);
  const sumsResponse = await fetch(metadata.shasums_url, {redirect:'manual'});
  const sigResponse = await fetch(metadata.shasums_signature_url, {redirect:'manual'});
  if (!sumsResponse.ok || !sigResponse.ok) throw new Error('Checksum grant download failed');
  const sums = await sumsResponse.text();
  const sig = await sigResponse.arrayBuffer();
  if (sums !== manifest) throw new Error('Returned manifest differs from published manifest');
  const advertisedKey = await openpgp.readKey({armoredKey:metadata.signing_keys.gpg_public_keys[0].ascii_armor});
  const signatureText = new TextDecoder().decode(sig);
  const detached = signatureText.includes('-----BEGIN PGP SIGNATURE-----') ? await openpgp.readSignature({armoredSignature:signatureText}) : await openpgp.readSignature({binarySignature:new Uint8Array(sig)});
  if (advertisedKey.getFingerprint() !== (await openpgp.readKey({armoredKey:publicKey})).getFingerprint()) throw new Error('Advertised signing key differs from publisher key');
  const verified = await openpgp.verify({message:await openpgp.createMessage({binary:new TextEncoder().encode(sums)}),signature:detached,verificationKeys:advertisedKey});
  if (!verified.signatures.length) throw new Error('No detached signature');
  await verified.signatures[0].verified;
  const downloaded = await fetch(metadata.download_url, {redirect:'manual'});
  if (!downloaded.ok) throw new Error(`Artifact download returned ${downloaded.status}`);
  if (createHash('sha256').update(Buffer.from(await downloaded.arrayBuffer())).digest('hex') !== sha) throw new Error('Downloaded artifact digest mismatch');
  console.log(`Provider smoke passed: ${name} ${version} ${os}/${arch}`);
} finally {
  // Unique names make it safe to remove only records created by this run.
  if (providerCreated) try { await call(`/api/v1/registry-providers/private/default/${name}`, {role:'admin',method:'DELETE',expected:204}); } catch (error) { console.error(`Cleanup failed for provider ${name}: ${error.message}`); process.exitCode=1; }
  if (keyId) try { await call(`/api/v1/gpg-keys/${encodeURIComponent(keyId)}`, {role:'admin',method:'DELETE',expected:204}); } catch (error) { console.error(`Cleanup failed for key ${keyId}: ${error.message}`); process.exitCode=1; }
  await rm(tmp,{recursive:true,force:true});
}

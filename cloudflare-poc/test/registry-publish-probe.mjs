import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const [registryDirectory, publisherPath, hostedFixturePath] = process.argv.slice(2);
if (!registryDirectory || !publisherPath) {
  throw new Error('Usage: node registry-publish-probe.mjs <cloudflare-registry checkout directory> <pinned terrapod-publish executable> [isolated-hosted-fixture.json]');
}

const run = promisify(execFile);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const publisher = resolve(publisherPath);
const { stdout: version } = await run(publisher, ['version']);
assert.equal(version.trim(), '2.0.0-beta.7');
const openpgp = createRequire(resolve(registryDirectory, 'package.json'))('openpgp');
const actors = {
  admin: { id: 'admin@fixture.example', role: 'admin' },
  publisher: { id: 'publisher@fixture.example', role: 'write', labels: { team: 'fixture' } },
  reader: { id: 'reader@fixture.example', role: 'read', labels: { team: 'fixture' } },
  outsider: { id: 'outsider@fixture.example', role: 'read', labels: { team: 'other' } },
};
async function registryFixture() {
  if (hostedFixturePath) {
    assert.equal((await stat(hostedFixturePath)).mode & 0o077, 0, 'Protect the fixture credential file');
    const contents = await readFile(hostedFixturePath, 'utf8');
    let fixture;
    try { fixture = JSON.parse(contents); }
    catch { throw new Error('Invalid hosted fixture JSON'); }
    const { origin, tokens } = fixture ?? {};
    if (typeof origin !== 'string' || !/^https:\/\/terrapod-registry-[a-f0-9]{12,20}\.[a-z0-9-]+\.workers\.dev$/.test(origin)) {
      throw new Error('Use a dedicated registry fixture Worker');
    }
    const url = new URL(origin);
    for (const role of Object.keys(actors)) {
      if (typeof tokens?.[role] !== 'string' || !/^[a-f0-9]{64}$/.test(tokens[role])) throw new Error(`Invalid fixture token for ${role}`);
    }
    assert.equal(new Set(Object.keys(actors).map(role => tokens[role])).size, 4, 'Use distinct fixture tokens');
    return { url, tokens };
  }
  const { workerFixture } = await import(pathToFileURL(resolve(registryDirectory, 'test/worker.mjs')));
  const tokens = Object.fromEntries(Object.keys(actors).map(role => [role, randomBytes(32).toString('hex')]));
  const { mf, url } = await workerFixture({ bindings: {
    AUTH_TOKENS: JSON.stringify(Object.fromEntries(Object.entries(actors).map(([role, actor]) => [hash(tokens[role]), actor]))),
    GRANT_KEY: randomBytes(32).toString('hex'),
  } });
  return { mf, url, tokens };
}

const { mf, url, tokens } = await registryFixture();
let scratch;
try {
  if (mf) assert.equal(url.hostname, '127.0.0.1');
  scratch = await mkdtemp(join(tmpdir(), 'terrapod-registry-publish-'));
  const source = join(scratch, 'module');
  const fixture = 'output "example" { value = "pinned-publisher" }\n';
  const providerBinary = '#!/bin/sh\nexit 1\n';
  const artifactVersion = '1.0.0';
  const name = `pinnedfixture${randomBytes(5).toString('hex')}`;
  const labels = { team: 'fixture' };
  const binaryPath = join(scratch, 'provider');
  await Promise.all([mkdir(source), writeFile(binaryPath, providerBinary, { mode: 0o700 })]);
  await writeFile(join(source, 'main.tf'), fixture);
  const invoke = (command, args, options = {}) => run(command, args, { cwd: scratch, timeout: 60_000, ...options });
  const publish = async (kind, args) => {
    try {
      await invoke(publisher, [kind, '--host', url.origin, '--name', name, '--version', artifactVersion, ...args], {
        env: { PATH: process.env.PATH, TERRAPOD_TOKEN: tokens.publisher },
      });
      return 'published';
    } catch (error) {
      if (error.code === 1 && /409|conflict/i.test(error.stderr ?? '')) return 'conflict';
      throw new Error(`Pinned ${kind} publish failed with exit status ${Number.isInteger(error.code) ? error.code : 'unavailable'}`);
    }
  };
  const request = (path, role, init = {}) => {
    const target = new URL(path, url);
    assert.equal(target.origin, url.origin);
    return fetch(target, { ...init, redirect: 'manual', headers: { ...init.headers, ...(role && { authorization: `Bearer ${tokens[role]}` }) } });
  };
  const expectResponse = async (path, role, status, init) => {
    const response = await request(path, role, init);
    assert.equal(response.status, status, `${init?.method ?? 'GET'} ${new URL(path, url).pathname}`);
    return response;
  };
  const register = (type, attributes, role = 'publisher') => expectResponse(`/api/v1/${type}`, role, 201, {
    method: 'POST', headers: { 'content-type': 'application/vnd.api+json' },
    body: JSON.stringify({ data: { type, attributes } }),
  });
  const download = async location => {
    const grant = new URL(location);
    assert.equal(grant.origin, url.origin);
    assert.ok(grant.search);
    await expectResponse(grant.pathname, undefined, 404);
    return Buffer.from(await (await expectResponse(grant, undefined, 200)).arrayBuffer());
  };

  const discovery = await (await expectResponse('/.well-known/terraform.json', undefined, 200)).json();
  assert.equal(discovery['modules.v1'], '/api/tfe/v2/registry/modules/');
  assert.equal(discovery['providers.v1'], '/api/tfe/v2/registry/providers/');
  await register('registry-modules', { name, provider: 'fixture', labels });
  const moduleArgs = ['--provider', 'fixture', '--source', source];
  assert.equal(await publish('module', moduleArgs), 'published');
  assert.equal(await publish('module', moduleArgs), 'conflict');
  const modulePath = `${discovery['modules.v1']}default/${name}/fixture`;
  const listed = await (await expectResponse(`${modulePath}/versions`, 'reader', 200)).json();
  assert.deepEqual(listed.modules[0].versions, [{ version: artifactVersion }]);
  const moduleDownload = `${modulePath}/${artifactVersion}/download`;
  await expectResponse(moduleDownload, undefined, 401);
  await expectResponse(moduleDownload, 'outsider', 404);
  const moduleGrant = await expectResponse(moduleDownload, 'reader', 204);
  const moduleBytes = await download(moduleGrant.headers.get('x-terraform-get'));
  await writeFile(join(scratch, 'module.tar.gz'), moduleBytes);
  assert.equal((await invoke('tar', ['-xOzf', 'module.tar.gz', 'main.tf'])).stdout, fixture);

  const { publicKey, privateKey } = await openpgp.generateKey({ type: 'rsa', rsaBits: 2048,
    userIDs: [{ name: 'Pinned publisher fixture' }] });
  const keyPath = join(scratch, 'fixture-private.asc');
  await writeFile(keyPath, privateKey, { mode: 0o600 });
  await register('gpg-keys', { namespace: 'default', 'ascii-armor': publicKey }, 'admin');
  await register('registry-providers', { name, labels });
  assert.equal(await publish('provider', ['--signing-key', keyPath, '--binary', `linux/amd64=${binaryPath}`]), 'published');
  const providerPath = `${discovery['providers.v1']}default/${name}`;
  const versions = await (await expectResponse(`${providerPath}/versions`, 'reader', 200)).json();
  assert.ok(versions.versions.some(entry => entry.version === artifactVersion && entry.platforms.some(platform => platform.os === 'linux' && platform.arch === 'amd64')));
  const providerDownload = `${providerPath}/${artifactVersion}/download/linux/amd64`;
  await expectResponse(providerDownload, undefined, 401);
  await expectResponse(providerDownload, 'outsider', 404);
  const metadata = await (await expectResponse(providerDownload, 'reader', 200)).json();
  assert.equal(metadata.filename, `terraform-provider-${name}_${artifactVersion}_linux_amd64.zip`);
  const [zip, sums, signature] = await Promise.all([download(metadata.download_url), download(metadata.shasums_url), download(metadata.shasums_signature_url)]);
  assert.equal(metadata.shasum, hash(zip));
  assert.equal(sums.toString(), `${hash(zip)}  ${metadata.filename}\n`);
  const advertised = await openpgp.readKey({ armoredKey: metadata.signing_keys.gpg_public_keys[0].ascii_armor });
  assert.equal(advertised.getFingerprint(), (await openpgp.readKey({ armoredKey: publicKey })).getFingerprint());
  const verification = await openpgp.verify({ message: await openpgp.createMessage({ binary: sums }),
    signature: await openpgp.readSignature({ binarySignature: signature }), verificationKeys: advertised });
  assert.equal(verification.signatures.length, 1);
  await verification.signatures[0].verified;
  await writeFile(join(scratch, 'provider.zip'), zip);
  assert.equal((await invoke('unzip', ['-p', 'provider.zip', `terraform-provider-${name}_v${artifactVersion}`])).stdout, providerBinary);
  console.log(JSON.stringify({ publisher: version.trim(), module: { name, bytes: moduleBytes.length, sha256: hash(moduleBytes) },
    provider: { platform: 'linux/amd64', bytes: zip.length, sha256: hash(zip), signatureVerified: true } }));
} finally {
  await mf?.dispose();
  if (scratch) await rm(scratch, { recursive: true, force: true });
}

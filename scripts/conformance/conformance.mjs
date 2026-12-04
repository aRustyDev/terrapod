#!/usr/bin/env node
import { createHash, randomUUID } from 'node:crypto';
import { access, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const VERSION = 1;
const sourceCommit = '9f90abaad84d50556ee3bcd705eb9569439b5f35';
const validateSource = {
  'discovery.get': v => v.status === 200 && ['/api/tfe/v2/', '/api/v2/'].includes(v.tfeApi),
  'workspace.authenticated-read': v => v.status === 200 && v.resourceType === 'workspaces' && v.idMatches && v.nameMatches,
  'workspace.anonymous-read': v => [401, 403].includes(v.status),
};
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const status = x => Number.isInteger(x) && x >= 100 && x <= 599 ? x : null;
const bool = x => typeof x === 'boolean' ? x : null;
const str = x => typeof x === 'string' ? x : null;
const kind = x => x === null ? 'null' : Array.isArray(x) ? 'array' : typeof x;
const discoveryPath = value => value === '/api/v2/' || value === '/api/tfe/v2/' ? value : typeof value === 'string' ? 'other' : null;

async function request(fixture, path, authenticated = true, options = {}) {
  const headers = { accept: 'application/vnd.api+json', ...(options.headers || {}) };
  if (authenticated) headers.authorization = `Bearer ${fixture.adminToken}`;
  const response = await fetch(new URL(path, fixture.origin), { ...options, headers, redirect: 'manual', signal: AbortSignal.timeout(15000) });
  let body = null;
  try { body = await response.json(); } catch { /* status still matters */ }
  return { response, body };
}

const builtin = [
  { id: 'discovery.get', title: 'Service discovery', evidence: 'local', async run(f) {
    const { response, body } = await request(f, '/.well-known/terraform.json', false);
    return { status: status(response.status), bodyType: kind(body), tfeApi: discoveryPath(body?.['tfe.v2']) };
  } },
  { id: 'workspace.authenticated-read', title: 'Authenticated workspace read', evidence: 'local', async run(f) {
    const name = `conformance-${randomUUID()}`;
    const seed = await request(f, '/api/tfe/v2/organizations/default/workspaces', true, {
      method: 'POST', headers: { 'content-type': 'application/vnd.api+json' },
      body: JSON.stringify({ data: { type: 'workspaces', attributes: { name } } })
    });
    const id = str(seed.body?.data?.id);
    if (![200, 201].includes(seed.response.status) || !id || seed.body?.data?.type !== 'workspaces') throw new Error('workspace seed failed');
    const result = await request(f, `/api/tfe/v2/organizations/default/workspaces/${encodeURIComponent(name)}`);
    return { status: status(result.response.status), bodyType: kind(result.body), resourceType: result.body?.data?.type === 'workspaces' ? 'workspaces' : null, idMatches: bool(result.body?.data?.id === id), nameMatches: bool(result.body?.data?.attributes?.name === name) };
  } },
  { id: 'workspace.anonymous-read', title: 'Anonymous workspace access', evidence: 'local', async run(f) {
    const { response, body } = await request(f, '/api/tfe/v2/organizations/default/workspaces', false);
    return { status: status(response.status), bodyType: kind(body), hasErrors: bool(Array.isArray(body?.errors)) };
  } }
];

// Extensions must provide an explicit field schema; no unapproved response data is serialized.
async function loadCases() {
  const extensions = new URL('./cases.mjs', import.meta.url);
  const available = await access(extensions).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  const extras = available ? (await import(extensions)).cases : [];
  if (!Array.isArray(extras)) throw new Error('invalid case extensions');
  const all = [...builtin, ...extras];
  const seen = new Set();
  for (const c of all) {
    if (!/^[a-z0-9][a-z0-9.-]*$/.test(c.id) || seen.has(c.id) || typeof c.run !== 'function' || !['implementation', 'local', 'hosted'].includes(c.evidence)) throw new Error('invalid case definition');
    if (!builtin.includes(c) && (typeof c.validateSource !== 'function' || !isObject(c.schema) || Object.values(c.schema).some(t => !['boolean','number','enum'].includes(t)))) throw new Error('invalid extension schema');
    seen.add(c.id);
  }
  return all;
}
function project(c, value) {
  if (!isObject(value)) throw new Error('invalid projection');
  if (builtin.includes(c)) {
    const schemas = {
      'discovery.get': { status:'number', bodyType:'kind', tfeApi:'path' },
      'workspace.authenticated-read': { status:'number', bodyType:'kind', resourceType:'resource', idMatches:'boolean', nameMatches:'boolean' },
      'workspace.anonymous-read': { status:'number', bodyType:'kind', hasErrors:'boolean' }
    };
    const schema = schemas[c.id], out = {};
    for (const [key, type] of Object.entries(schema)) {
      const v = value[key];
      if (v === null || (type === 'number' && Number.isInteger(v)) || (type === 'boolean' && typeof v === 'boolean') || (type === 'kind' && ['null','array','object','string','number','boolean'].includes(v)) || (type === 'path' && ['/api/v2/', '/api/tfe/v2/', 'other'].includes(v)) || (type === 'resource' && v === 'workspaces')) out[key] = v;
      else throw new Error('invalid projection field');
    }
    return out;
  }
  const out = {};
  for (const [key, type] of Object.entries(c.schema)) {
    const v = value[key];
    if (type === 'boolean' && typeof v === 'boolean') out[key] = v;
    else if (type === 'number' && Number.isFinite(v)) out[key] = v;
    else if (type === 'enum' && Array.isArray(c.enums?.[key]) && c.enums[key].includes(v) && typeof v === 'string') out[key] = v;
    else throw new Error('invalid projection field');
  }
  return out;
}
async function fixture(which, dir, signal) {
  const module = await import(`./fixture-${which}.mjs`);
  const start = which === 'upstream' ? module.startUpstream : module.startTarget;
  if (typeof start !== 'function') throw new Error('fixture entry point missing');
  const f = await start(which === 'upstream' ? { sourceDir: dir, signal } : { candidateDir: dir, signal });
  if (!f || typeof f.origin !== 'string' || typeof f.adminToken !== 'string' || typeof f.fingerprint !== 'string' || typeof f.close !== 'function') throw new Error('fixture invalid');
  const url = new URL(f.origin);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
      (which === 'upstream' ? f.fingerprint !== sourceCommit : !/^sha256:[a-f0-9]{64}$/.test(f.fingerprint))) {
    await f.close();
    throw new Error('fixture origin or fingerprint invalid');
  }
  return f;
}
let interrupted = 0;

async function observe(which, dir, cases) {
  const controller = new AbortController();
  const stop = code => {
    interrupted ||= code;
    controller.abort();
  };
  const onInterrupt = () => stop(130);
  const onTermination = () => stop(143);
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTermination);
  let f;
  try {
    f = await fixture(which, dir, controller.signal);
    controller.signal.throwIfAborted();
    const image = process.env.TERRAPOD_TOFU_IMAGE;
    if (image && cases.some(c => c.id === 'opentofu.discovery-init')) {
      const { addTofuDockerInit } = await import('./tofu-fixture.mjs');
      try {
        f = await addTofuDockerInit(f, { image });
      } catch {
        console.error('OpenTofu TLS fixture unavailable. Continuing other cases.');
      }
    }
    const observations = [];
    for (const c of cases) {
      controller.signal.throwIfAborted();
      if (c.requires?.some(key => !f.capabilities?.[key])) {
        observations.push({ id: c.id, blocked: 'fixture capability unavailable' });
        continue;
      }
      try {
        const value = project(c, await c.run(f));
        const validate = c.validateSource ?? validateSource[c.id];
        observations.push(which === 'upstream' && validate && !validate(value)
          ? { id: c.id, blocked: 'source invariant failed', value }
          : { id: c.id, value });
      } catch {
        observations.push({ id: c.id, blocked: 'case could not be observed' });
      }
    }
    controller.signal.throwIfAborted();
    return { version: VERSION, fingerprint: f.fingerprint, observations };
  } finally {
    try {
      await f?.close();
      controller.signal.throwIfAborted();
    } finally {
      process.removeListener('SIGINT', onInterrupt);
      process.removeListener('SIGTERM', onTermination);
    }
  }
}
function validateCapture(data, cases) {
  if (!isObject(data) || data.version !== VERSION || data.fingerprint !== sourceCommit || !Array.isArray(data.observations) || data.observations.length !== cases.length || typeof data.integrity !== 'string') throw new Error('invalid source capture');
  const payload = { version: data.version, fingerprint: data.fingerprint, observations: data.observations };
  if (digest(payload) !== data.integrity) throw new Error('invalid source capture');
  for (let i = 0; i < cases.length; i++) {
    const item = data.observations[i], c = cases[i];
    if (!isObject(item) || item.id !== c.id) throw new Error('invalid source capture');
    const checked = { id: c.id };
    if (item.blocked) {
      if (!['fixture capability unavailable', 'source invariant failed', 'case could not be observed'].includes(item.blocked)) throw new Error('invalid source capture');
      checked.blocked = item.blocked;
    }
    if (item.value !== undefined) checked.value = project(c, item.value);
    if ((!checked.value && !checked.blocked) || JSON.stringify(checked) !== JSON.stringify(item)) throw new Error('invalid source capture');
    const validate = c.validateSource ?? validateSource[c.id];
    if (!item.blocked && validate && !validate(checked.value)) throw new Error('invalid source capture');
  }
  return payload;
}
function args(argv) {
  const [command, ...rest] = argv, options = {};
  for (let i = 0; i < rest.length; i += 2) {
    if (!rest[i].startsWith('--') || rest[i + 1] === undefined || rest[i + 1].startsWith('--')) throw new Error('invalid arguments');
    options[rest[i].slice(2)] = rest[i + 1];
  }
  return { command, options };
}
async function main() {
  const { command, options } = args(process.argv.slice(2));
  const allCases = await loadCases();
  const selected = options.case?.split(',');
  const cases = selected ? allCases.filter(c => selected.includes(c.id)) : allCases;
  if (selected && cases.length !== selected.length) throw new Error('unknown or duplicate case ID');
  if (command === 'inventory') {
    const inventory = { version: VERSION, cases: cases.map(c => ({ id:c.id, title:c.title, evidence:c.evidence })) };
    if (options.source) { const { routeInventory } = await import('./route-inventory.mjs'); inventory.routes = await routeInventory(options.source); }
    console.log(JSON.stringify(inventory, null, 2)); return;
  }
  if (command === 'capture') {
    const source = options['source-dir'], candidate = options['candidate-dir'];
    if (Boolean(source) === Boolean(candidate) || !options.out) throw new Error('capture requires one fixture directory and --out');
    const payload = await observe(source ? 'upstream' : 'target', source ?? candidate, cases);
    await writeFile(options.out, JSON.stringify({ ...payload, integrity: digest(payload) }, null, 2) + '\n'); return;
  }
  if (command === 'compare') {
    if (!options.capture || !options['candidate-dir'] || !options.json || !options.markdown) throw new Error('compare requires --capture, --candidate-dir, --json, and --markdown');
    const source = validateCapture(JSON.parse(await readFile(options.capture, 'utf8')), cases);
    const target = await observe('target', options['candidate-dir'], cases);
    const results = cases.map((c, i) => {
      const expected = source.observations[i], actual = target.observations[i];
      const blocked = expected.blocked ?? actual.blocked;
      const missing = !blocked && c.isUnimplemented?.(expected.value, actual.value);
      const equal = JSON.stringify(expected.value) === JSON.stringify(actual.value);
      const result = blocked ? 'blocked' : missing ? 'unimplemented' : equal ? 'pass' : 'fail';
      return { id: c.id, title: c.title, result,
        implementation: missing ? 'unimplemented' : blocked ? 'undetermined' : 'observed',
        local: result, hosted: 'not-run', source: expected, target: actual };
    });
    const counts = Object.fromEntries(['pass', 'fail', 'unimplemented', 'blocked'].map(
      state => [state, results.filter(row => row.result === state).length],
    ));
    const result = counts.blocked ? 'blocked' : counts.fail || counts.unimplemented ? 'fail' : 'pass';
    const report = { version: VERSION, result, counts, sourceFingerprint: source.fingerprint, targetFingerprint: target.fingerprint, results };
    await writeFile(options.json, JSON.stringify(report, null, 2) + '\n');
    const lines = [
      '# Conformance report', '', '**' + result.toUpperCase() + '**', '',
      'Source commit `' + source.fingerprint + '`', '',
      'Candidate digest `' + target.fingerprint + '`', '',
      '| Case | Implementation | Local | Hosted |', '| --- | --- | --- | --- |',
      ...results.map(x => '| ' + x.id + ' | ' + x.implementation + ' | ' + x.local + ' | ' + x.hosted + ' |'), '',
    ];
    await writeFile(options.markdown, lines.join('\n'));
    process.exitCode = result === 'blocked' ? 2 : result === 'fail' ? 1 : 0;
    return;
  }
  throw new Error('use inventory, capture, or compare');
}
main().catch(error => {
  if (interrupted) {
    console.error('BLOCKED: conformance interrupted');
    process.exitCode = interrupted;
    return;
  }
  const storageExhausted = [error?.message, error?.stderr, error?.cause?.stderr]
    .some(text => typeof text === 'string' && /no space left on device/i.test(text));
  console.error(storageExhausted
    ? 'BLOCKED: fixture storage exhausted; no conformance verdict produced'
    : 'BLOCKED: invalid input, fixture, or source capture; no conformance verdict produced');
  process.exitCode = 2;
});

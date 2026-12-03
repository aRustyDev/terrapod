import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const tofu = process.env.TP_TOFU_BIN;
const runner = fileURLToPath(new URL('../runner/once.mjs', import.meta.url));
const config = `resource "terraform_data" "fixture" {
  provisioner "local-exec" {
    command = "test \\"$CLOUDFLARE_API_TOKEN\\" = apply-canary-8675309 && echo \\"$CLOUDFLARE_API_TOKEN\\""
  }
}`;

async function exercise(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'runner-secret-test-'));
  const wrapper = join(dir, 'tofu');
  await writeFile(wrapper, `#!/bin/sh\nif [ "$1" = plan ]; then\n  test "$CLOUDFLARE_API_TOKEN" = plan-canary-8675309 || exit 91\n  echo "$CLOUDFLARE_API_TOKEN"\nfi\nexec '${tofu}' "$@"\n`, { mode: 0o700 });
  let phase = 'plan', plan, state, logs = '', secretsRequests = 0, completion;
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c); const body = Buffer.concat(chunks);
    const path = new URL(req.url, 'http://localhost').pathname;
    if (path.endsWith('/claim')) return res.end(JSON.stringify({ id: 'run-test', token: 'lease', phase, workspace: 'ws', planDigest: options.badDigest ? 'bad' : plan && createHash('sha256').update(plan).digest('hex') }));
    if (path.endsWith('/config')) return res.end(config);
    if (path.endsWith('/liveness')) { res.statusCode = 204; return res.end(); }
    if (path.endsWith('/secrets')) {
      secretsRequests++;
      res.setHeader('x-terrapod-secret-delivery', options.delivery ?? `${phase}-env`);
      return res.end(JSON.stringify(options.document ?? { CLOUDFLARE_API_TOKEN: `${phase}-canary-8675309` }));
    }
    if (path.endsWith('/log')) { logs += body; res.statusCode = 204; return res.end(); }
    if (path.endsWith('/plan')) { if (req.method === 'PUT') { plan = body; return res.end('{}'); } return res.end(plan); }
    if (path.endsWith('/state-versions')) { res.statusCode = 201; return res.end(JSON.stringify({ data: { attributes: { 'hosted-state-upload-url': `http://127.0.0.1:${server.address().port}/upload` } } })); }
    if (path === '/upload') { state = body; return res.end(); }
    if (path.endsWith('/complete')) { completion = JSON.parse(body); return res.end(JSON.stringify({ data: { attributes: { status: 'applied' } } })); }
    res.statusCode = 404; res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const run = () => new Promise(resolve => {
    const child = spawn(process.execPath, [runner], { env: { ...process.env, TP_CONTROL_URL: `http://127.0.0.1:${server.address().port}`, TP_ALLOW_LOCAL_HTTP: 'true', TP_RUNNER_TOKEN: 'runner', TP_TOFU_BIN: wrapper } });
    let output = ''; child.stdout.on('data', b => output += b); child.stderr.on('data', b => output += b);
    child.on('close', code => resolve({ code, output }));
  });
  try {
    const first = await run();
    if (options.planOnly) return { first, logs, secretsRequests, completion };
    phase = 'apply'; const second = await run();
    return { first, second, plan, state, logs, secretsRequests, completion };
  } finally { server.close(); await rm(dir, { recursive: true, force: true }); }
}

test('provider secrets reach actual plan and apply processes without entering artifacts', { skip: !tofu, timeout: 60000 }, async () => {
  const result = await exercise();
  assert.equal(result.first.code, 0, result.first.output); assert.equal(result.second.code, 0, result.second.output);
  assert.equal(result.secretsRequests, 2); assert.equal(result.completion.outcome, 'success');
  for (const artifact of [result.logs, result.plan, result.state, result.first.output, result.second.output]) {
    assert.doesNotMatch(artifact.toString(), /(?:plan|apply)-canary-8675309/);
  }
  assert.match(result.logs, /\[REDACTED\]/);
});

test('invalid environment keys and phase tags fail before plan', { skip: !tofu, timeout: 60000 }, async () => {
  for (const options of [{ document: { PATH: 'bad' } }, { document: { TF_VAR_x: 'bad' } }, { document: { CLOUDFLARE_API_TOKEN: 1 } }, { delivery: 'apply-env' }]) {
    const result = await exercise({ ...options, planOnly: true });
    assert.equal(result.first.code, 1); assert.equal(result.completion.outcome, 'failure');
  }
});

test('apply verifies approved digest before resolving secrets', { skip: !tofu, timeout: 60000 }, async () => {
  const result = await exercise({ badDigest: true });
  assert.equal(result.first.code, 0, result.first.output); assert.equal(result.second.code, 1);
  assert.equal(result.secretsRequests, 1); assert.match(result.second.output, /digest differs/);
});

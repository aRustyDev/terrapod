import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [origin, secretFile] = process.argv.slice(2);
if (!origin || !secretFile || !/^https:\/\/terrapod-registry-runner-[a-f0-9]{12,20}\.[a-z0-9-]+\.workers\.dev$/.test(origin)) {
  throw new Error('Usage: node smoke.mjs <dedicated runner origin> <protected runner secrets file>');
}
const { RUNNER_CHECK_KEY: token } = JSON.parse(await readFile(secretFile, 'utf8'));
assert.ok(token);
const request = (tool, headers) => fetch(new URL(tool, origin), {
  method: 'POST', headers, redirect: 'manual', signal: AbortSignal.timeout(180_000),
});

const denied = await request('terraform');
assert.equal(denied.status, 401);
await denied.body?.cancel();
for (const [tool, version] of [['terraform', '1.14.9'], ['tofu', '1.12.4']]) {
  const response = await request(tool, { Authorization: `Bearer ${token}` });
  if (!response.ok) throw new Error(`${tool} returned ${response.status}: ${(await response.text()).slice(0, 300)}`);
  const receipt = await response.json();
  assert.deepEqual([receipt.tool, receipt.version, receipt.platform, receipt.output], [tool, version, 'linux_amd64', 'isolated-runner']);
  assert.match(receipt.sha256, /^[0-9a-f]{64}$/);
  console.log(JSON.stringify(receipt));
}

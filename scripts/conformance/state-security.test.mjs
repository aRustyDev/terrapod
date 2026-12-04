import assert from 'node:assert/strict';
import { stateDownloadCase } from './state/state-browser-case.mjs';

process.env.TERRAPOD_BROWSER_BUILD = '/unused';
process.env.TERRAPOD_BROWSER_EXECUTABLE = '/unused';
const fixture = { origin: 'http://127.0.0.1:12345', adminToken: 'synthetic' };
const originalFetch = globalThis.fetch;
let calls = 0;
globalThis.fetch = async (url, options) => {
  assert.equal(new URL(url).origin, fixture.origin);
  assert.equal(options.redirect, 'manual');
  assert.ok(options.signal);
  calls++;
  if (calls === 1) return Response.json({ data: { id: 'ws-fixture' } }, { status: 201 });
  if (calls === 2) return new Response(null, { status: 200 });
  return Response.json({ data: { id: 'sv-fixture', attributes: {
    'hosted-state-upload-url': 'http://127.0.0.1:9999/upload?token=synthetic',
  } } }, { status: 201 });
};
try {
  await assert.rejects(stateDownloadCase.run(fixture), /Invalid fixture upload origin/);
  assert.equal(calls, 3);
} finally {
  globalThis.fetch = originalFetch;
}

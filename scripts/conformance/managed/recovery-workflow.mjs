import { createHash, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';

const tfe = '/api/tfe/v2';
const native = '/api/terrapod/v1';
const stopped = ['canceled', 'cancelled', 'errored', 'state_diverged'];
const terminal = new Set([...stopped, 'applied', 'discarded', 'planned_and_finished']);

function configuration(marker, hold) {
  const command = hold ? `umask 077; printf %s ${marker} > /tmp/tpconf-${marker}; sleep 240` : 'true';
  const data = Buffer.from(`terraform { required_version = "= 1.12.4" }\nresource "terraform_data" "fixture" {\n  input = "${marker}"\n  triggers_replace = ["${marker}"]\n  provisioner "local-exec" { command = "${command}" }\n}\noutput "fixture_marker" { value = terraform_data.fixture.output }\n`);
  const entry = Buffer.alloc(512);
  const write = (offset, size, text) => entry.write(text, offset, size, 'ascii');
  const octal = (offset, size, value) => write(offset, size, value.toString(8).padStart(size - 1, '0') + '\0');
  write(0, 100, 'main.tf');
  octal(100, 8, 0o644);
  octal(108, 8, 0);
  octal(116, 8, 0);
  octal(124, 12, data.length);
  octal(136, 12, 0);
  entry.fill(32, 148, 156);
  write(156, 1, '0');
  write(257, 6, 'ustar\0');
  write(263, 2, '00');
  octal(148, 8, entry.reduce((sum, value) => sum + value, 0));
  return gzipSync(Buffer.concat([entry, data, Buffer.alloc((512 - data.length % 512) % 512), Buffer.alloc(1024)]));
}

export async function exerciseInterruptedApply(fixture, options) {
  const { workspaceId, platform, guestOrigin, signal, observeCheckpoint, observeStop, probeStale, report = () => {} } = options;
  if (!['candidate', 'native'].includes(platform) || !workspaceId || !observeCheckpoint || !observeStop) {
    throw new Error('The recovery fixture requires a private workspace and actual Job observers');
  }
  const origin = new URL(fixture.origin);
  if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1' || origin.username || origin.password) {
    throw new Error('Recovery requires a loopback control fixture');
  }
  const allowed = new Set([origin.origin, fixture.controlOrigin, fixture.transferOrigin, guestOrigin].filter(Boolean));
  const workspace = `/workspaces/${encodeURIComponent(workspaceId)}`;
  const runPath = id => `${tfe}/runs/${encodeURIComponent(id)}`;
  function timeout() {
    const bound = AbortSignal.timeout(15000);
    return signal ? AbortSignal.any([signal, bound]) : bound;
  }
  async function api(path, { method = 'GET', body, status = 200 } = {}) {
    const headers = { authorization: `Bearer ${fixture.adminToken}`, accept: 'application/vnd.api+json' };
    if (body !== undefined) headers['content-type'] = 'application/vnd.api+json';
    const response = await fetch(new URL(path, origin), {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual', signal: timeout(),
    });
    if (response.status !== status) throw new Error(`Fixture API returned HTTP ${response.status}`);
    return (await response.json()).data;
  }
  async function transfer(rawURL, method, body) {
    let url = new URL(rawURL, origin);
    for (let redirects = 0; redirects < 2; redirects++) {
      if (!allowed.has(url.origin) || url.username || url.password || url.hash) throw new Error('Transfer origin is outside the isolated fixture');
      if (url.origin === guestOrigin) url.host = origin.host;
      const headers = {};
      if (body !== undefined) headers['content-type'] = 'application/octet-stream';
      if (platform === 'native' && method === 'GET' && redirects === 0 && url.origin === origin.origin) {
        headers.authorization = `Bearer ${fixture.adminToken}`;
      }
      const response = await fetch(url, { method, body, headers, redirect: 'manual', signal: timeout() });
      const location = response.headers.get('location');
      if (method === 'GET' && location && [301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        url = new URL(location, url);
        continue;
      }
      if (!response.ok) throw new Error(`Fixture transfer returned HTTP ${response.status}`);
      if (method !== 'GET') { await response.body?.cancel(); return; }
      const chunks = [];
      let bytes = 0;
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) throw new Error('Fixture state exceeded its expected size');
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    }
    throw new Error('Fixture transfer exceeded the redirect limit');
  }

  async function runStatus(id, accept, { trace = false } = {}) {
    const deadline = Date.now() + 120000;
    let previous;
    while (Date.now() < deadline) {
      const run = await api(runPath(id));
      const status = run?.attributes?.status;
      if (trace && status !== previous) await report({ step: 'run-after-cancel', runStatus: status });
      previous = status;
      if (accept.includes(status)) return run;
      if (terminal.has(status)) throw new Error(`Run stopped at ${status} before its expected state`);
      await delay(1000, undefined, { signal });
    }
    throw new Error('Timed out waiting for the fixture run');
  }

  async function apply(marker, hold = false) {
    const version = await api(tfe + workspace + '/configuration-versions', {
      method: 'POST', status: 201,
      body: { data: { type: 'configuration-versions', attributes: { speculative: false, 'auto-queue-runs': false } } },
    });
    await transfer(version.attributes['upload-url'], 'PUT', configuration(marker, hold));
    const run = await api(tfe + '/runs', {
      method: 'POST', status: 201,
      body: { data: { type: 'runs', attributes: { 'plan-only': false, 'auto-apply': false, 'save-plan': true },
        relationships: { workspace: { data: { type: 'workspaces', id: workspaceId } },
          'configuration-version': { data: { type: 'configuration-versions', id: version.id } } } } },
    });
    await runStatus(run.id, ['planned', 'policy_checked']);
    await api(runPath(run.id) + '/actions/apply', { method: 'POST', body: {} });
    return run.id;
  }
  const current = () => api(tfe + workspace + '/current-state-version');
  const stateBytes = state => transfer(state.attributes['hosted-state-download-url'], 'GET');
  const stateRun = state => state.relationships?.run?.data?.id ?? null;
  const baselineMarker = randomUUID();
  const baselineRun = await apply(baselineMarker);
  await runStatus(baselineRun, ['applied']);
  const baseline = await current();
  const replacement = JSON.parse(await stateBytes(baseline));
  if (replacement.outputs?.fixture_marker?.value !== baselineMarker) throw new Error('Baseline state did not come from the fixture apply');
  if (platform === 'native' && stateRun(baseline) !== baselineRun) throw new Error('Baseline state did not link its fixture run');
  await report({ step: 'baseline', applied: true });

  const marker = randomUUID();
  const interruptedRun = await apply(marker, true);
  await runStatus(interruptedRun, ['applying']);
  const checkpoint = await observeCheckpoint({ runId: interruptedRun, marker });
  if (!checkpoint?.uid || checkpoint.runId !== interruptedRun || checkpoint.markerObserved !== true) throw new Error('Apply Job checkpoint did not match the run');
  await report({ step: 'checkpoint', observed: true });
  const prior = await probeStale?.({ stage: 'before-cancel', runId: interruptedRun, checkpoint });
  const cancellation = await api(runPath(interruptedRun) + '/actions/cancel', { method: 'POST', body: {} });
  await report({ step: 'cancel-accepted', runStatus: cancellation?.attributes?.status });
  const job = await observeStop({ runId: interruptedRun, uid: checkpoint.uid });
  if (job?.stopped !== true || job.uid !== checkpoint.uid) throw new Error('The checkpoint Job did not stop');
  await report({ step: 'job-stopped', exactJob: true });
  const terminated = await runStatus(interruptedRun, [...stopped, 'applied'], { trace: true });
  await report({ step: 'terminal-status', runStatus: terminated.attributes.status });
  const afterStop = await current();
  const statePreserved = afterStop.id === baseline.id;
  const cancellationCommitObserved = platform === 'native' && !statePreserved &&
    terminated.attributes.status === 'applied' && stateRun(afterStop) === interruptedRun;
  await report({ step: 'state-after-cancel', statePreserved, cancellationCommitObserved });
  if ((!statePreserved || terminated.attributes.status === 'applied') && !cancellationCommitObserved) {
    return { jobObserved: true, stopObserved: true, recovered: false, statePreserved, staleChecked: false };
  }
  const interruptedWorkspace = await api(native + workspace);
  const diverged = interruptedWorkspace?.attributes?.['state-diverged'];
  await report({ step: 'stop', jobStopped: true, runStatus: terminated.attributes.status, statePreserved, diverged });
  const stale = await probeStale?.({ stage: 'after-cancel', runId: interruptedRun, checkpoint, prior });

  replacement.serial = Number(afterStop.attributes.serial) + 1;
  const contents = Buffer.from(JSON.stringify(replacement));
  const state = { serial: replacement.serial, lineage: replacement.lineage, md5: createHash('md5').update(contents).digest('hex') };
  let recovery;
  if (platform === 'candidate') {
    recovery = await api(native + workspace + '/actions/recover-state', {
      method: 'POST', status: 201, body: { 'expected-state-version': afterStop.id,
        reason: 'Reviewed baseline from the isolated interrupted-apply fixture', ...state },
    });
  } else {
    recovery = await api(tfe + workspace + '/state-versions', {
      method: 'POST', status: 201, body: { data: { type: 'state-versions', attributes: state } },
    });
  }
  await transfer(recovery.attributes['hosted-state-upload-url'], 'PUT', contents);
  const recovered = await current();
  if (recovered.id !== recovery.id || recovered.id === afterStop.id || !(await stateBytes(recovered)).equals(contents)) {
    throw new Error('Reviewed state was not committed with the expected bytes');
  }
  const recoveredWorkspace = await api(native + workspace);
  const divergenceCleared = recoveredWorkspace?.attributes?.['state-diverged'] === false;
  if (diverged && !divergenceCleared) throw new Error('Reviewed state did not clear workspace divergence');
  await report({ step: 'reviewed-recovery', committed: true, exactBytes: true, divergenceCleared });

  const resumedMarker = randomUUID();
  const resumedRun = await apply(resumedMarker);
  await runStatus(resumedRun, ['applied']);
  const resumed = await current();
  const actual = JSON.parse(await stateBytes(resumed));
  if (resumed.id === recovered.id || actual.outputs?.fixture_marker?.value !== resumedMarker) throw new Error('Resumed run did not commit its exact fixture marker');
  const runRelationship = stateRun(resumed) === resumedRun;
  if (platform === 'native' && !runRelationship) throw new Error('Resumed state did not link its fixture run');
  await report({ step: 'resumed-apply', applied: true, stateCommitted: true, runRelationship });
  return { jobObserved: true, stopObserved: true, recovered: true, statePreserved, cancellationCommitObserved, staleChecked: !!stale,
    ...(stale && { staleCallbackStatus: stale.callbackStatus, staleUploadStatus: stale.uploadStatus }) };
}

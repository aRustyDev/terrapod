import { startUpstream } from '../fixture-upstream.mjs';
import { startTarget } from './fixture.mjs';
import { stateDownloadCase } from './state-browser-case.mjs';

const lifetime = new AbortController();
const { signal } = lifetime;
const hangup = () => lifetime.abort(129);
const interrupt = () => lifetime.abort(130);
const terminate = () => lifetime.abort(143);
process.on('SIGHUP', hangup);
process.on('SIGINT', interrupt);
process.on('SIGTERM', terminate);

async function observe(start) {
  signal.throwIfAborted();
  const fixture = await start();
  try {
    signal.throwIfAborted();
    return { fingerprint: fixture.fingerprint, observation: await stateDownloadCase.run(fixture, { signal }) };
  } finally {
    await fixture.close();
    signal.throwIfAborted();
  }
}

const { TERRAPOD_PINNED_SOURCE: sourceDir, TERRAPOD_STATE_CANDIDATE: candidateDir } = process.env;
try {
  if (!sourceDir || !candidateDir || !process.env.TERRAPOD_NATIVE_FIXTURE_ROOT || process.env.TERRAPOD_STATE_GATEWAY !== '1') {
    throw new Error('State fixture configuration is incomplete');
  }
  const upstream = await observe(() => startUpstream({ sourceDir, signal }));
  if (!stateDownloadCase.validateSource(upstream.observation)) throw new Error('Upstream state observation is invalid');
  const candidate = await observe(() => startTarget({ candidateDir, signal }));
  const result = stateDownloadCase.validateSource(candidate.observation) ? 'pass' : 'fail';
  process.stdout.write(JSON.stringify({ case: stateDownloadCase.id, upstream, candidate, result, hosted: 'not-run' }, null, 2) + '\n');
  process.exitCode = result === 'pass' ? 0 : 1;
} catch {
  if (signal.aborted) process.exitCode = signal.reason;
  else {
    process.stdout.write(JSON.stringify({ case: stateDownloadCase.id, result: 'blocked', hosted: 'not-run' }) + '\n');
    process.exitCode = 2;
  }
} finally {
  process.removeListener('SIGHUP', hangup);
  process.removeListener('SIGINT', interrupt);
  process.removeListener('SIGTERM', terminate);
}

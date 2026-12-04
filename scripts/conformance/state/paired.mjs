import { startUpstream } from '../fixture-upstream.mjs';
import { startTarget } from './fixture.mjs';
import { stateDownloadCase } from './state-browser-case.mjs';

async function observe(start) {
  const fixture = await start();
  try {
    return { fingerprint: fixture.fingerprint, observation: await stateDownloadCase.run(fixture) };
  } finally {
    await fixture.close();
  }
}

const { TERRAPOD_PINNED_SOURCE: sourceDir, TERRAPOD_STATE_CANDIDATE: candidateDir } = process.env;
try {
  if (!sourceDir || !candidateDir || process.env.TERRAPOD_STATE_GATEWAY !== '1') throw new Error('State fixture configuration is incomplete');
  const upstream = await observe(() => startUpstream({ sourceDir }));
  if (!stateDownloadCase.validateSource(upstream.observation)) throw new Error('Upstream state observation is invalid');
  const candidate = await observe(() => startTarget({ candidateDir }));
  const result = stateDownloadCase.validateSource(candidate.observation) ? 'pass' : 'fail';
  process.stdout.write(JSON.stringify({ case: stateDownloadCase.id, upstream, candidate, result, hosted: 'not-run' }, null, 2) + '\n');
  process.exitCode = result === 'pass' ? 0 : 1;
} catch {
  process.stdout.write(JSON.stringify({ case: stateDownloadCase.id, result: 'blocked', hosted: 'not-run' }) + '\n');
  process.exitCode = 2;
}

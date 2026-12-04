// Scan locally captured, scoped evidence; never print input paths or matching bytes.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

async function privateInput(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid()) throw Error('Inputs must be owner-only regular files');
    return await file.readFile();
  } finally { await file.close(); }
}

try {
  const [canaryPath, logPath, d1Path, ...extra] = process.argv.slice(2);
  if (!canaryPath || !logPath || !d1Path || extra.length) throw Error('Expected canary, scoped log, and D1 evidence files');
  const canaries = JSON.parse((await privateInput(canaryPath)).toString('utf8'));
  if (!Array.isArray(canaries) || canaries.length === 0 || canaries.some(c => typeof c !== 'string' || !/^[a-f0-9]{64}$/.test(c))) throw Error('Invalid synthetic canary input');
  const [logs, d1] = await Promise.all([privateInput(logPath), privateInput(d1Path)]);
  if (!logs.length || !d1.length) throw Error('Evidence inputs must be nonempty');
  const count = evidence => canaries.filter(c => evidence.includes(Buffer.from(c))).length;
  const logMatches = count(logs), d1Matches = count(d1);
  console.log(JSON.stringify({check:'hosted-canary-evidence', status:logMatches || d1Matches ? 'failed' : 'passed', canaries:canaries.length, logs:{bytes:logs.length, matchingCanaries:logMatches}, d1:{bytes:d1.length, matchingCanaries:d1Matches}}));
  if (logMatches || d1Matches) process.exitCode = 1;
} catch {
  console.error('Canary evidence scan failed: invalid or inaccessible private input');
  process.exitCode = 1;
}

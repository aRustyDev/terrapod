import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// The guest operator replies in a caller-owned, mode-0700 fixture directory.
// No credentials or state bodies cross this interface.
export function makeRecoveryObservers(directory, { signal } = {}) {
  async function exchange(operation, data) {
    const id = `${operation}-${randomUUID()}`;
    const tmp = join(directory, `${id}.tmp`);
    const request = join(directory, `${id}.request.json`);
    const reply = join(directory, `${id}.reply.json`);
    try {
      await writeFile(tmp, JSON.stringify({ operation, ...data }) + '\n', { flag: 'wx', mode: 0o600 });
      await rename(tmp, request);
      const deadline = Date.now() + 90000;
      while (Date.now() < deadline) {
        signal?.throwIfAborted();
        try {
          const result = JSON.parse(await readFile(reply, 'utf8'));
          if (result.runId !== data.runId || typeof result.uid !== 'string') throw new Error('Observer did not confirm the fixture Job');
          return result;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        await delay(500, undefined, { signal });
      }
      throw new Error(`Timed out waiting for the guest ${operation} observation`);
    } finally {
      await Promise.all([tmp, request, reply].map(path => rm(path, { force: true })));
    }
  }
  return {
    observeCheckpoint: data => exchange('checkpoint', data),
    observeStop: data => exchange('stop', data),
  };
}

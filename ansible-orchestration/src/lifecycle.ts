import { identifier, json, launchResource } from './contracts';
import type { Launch } from './contracts';
import type { Controller } from './store';
import { jobResult } from './runner';
import type { RunnerLifecycle } from './runner';

const finished = new Set(['succeeded', 'failed', 'cancelled']);

/** Cancel waiting work immediately; claimed work must acknowledge its stop. */
export async function handleLifecycle(ctx: Controller, request: Request, path: string[]): Promise<Response | undefined> {
  if (request.method !== 'POST' || path.length !== 4 || path[0] !== 'launches' || path[2] !== 'actions' || path[3] !== 'cancel') return undefined;
  const id = identifier(path[1], 'launch id');
  const launch = await ctx.mutateLaunch(id, 'launch.cancel', (current: Launch) => {
    if (finished.has(current.status) || current.status === 'cancelling') return false;
    current.status = 'cancelling';
    for (const node of current.nodes) {
      if (node.status === 'running' || node.status === 'reconciling') node.status = 'cancelling';
      else if (node.status === 'pending' || node.status === 'queued' || node.status === 'awaiting-approval') node.status = 'cancelled';
    }
    return true;
  }, 'run:cancel');
  return json({ data: launchResource(launch) });
}

/** Fence expired attempts without replaying them; only a stop confirmation settles them. */
export async function reconcileAttempts(ctx: Controller): Promise<void> {
  let after = '';
  for (;;) {
    const page = await ctx.db.prepare(
      "SELECT id FROM ansible_launches WHERE id > ? AND status IN ('running', 'reconciling', 'cancelling') " +
      "AND EXISTS (SELECT 1 FROM json_each(ansible_launches.state, '$.nodes') n " +
      "WHERE json_extract(n.value, '$.status') = 'running' AND json_extract(n.value, '$.attempt.expiresAt') <= ?) " +
      'ORDER BY id LIMIT 100',
    ).bind(after, ctx.now).all<{ id: string }>();
    for (const row of page.results) {
      await ctx.mutateLaunch(row.id, 'attempt.expired', launch => {
        let changed = false;
        for (const node of launch.nodes) {
          if (node.status === 'running' && node.attempt && node.attempt.expiresAt <= ctx.now) {
            node.status = launch.status === 'cancelling' ? 'cancelling' : 'reconciling';
            changed = true;
          }
        }
        return changed;
      });
    }
    if (page.results.length < 100) return;
    after = page.results[page.results.length - 1].id;
  }
}

export const stopEvent: RunnerLifecycle = (ctx, launch, node, input) => {
  if (input.kind !== 'stopped') return false;
  if (node.status !== 'reconciling' && node.status !== 'cancelling' &&
      !(node.status === 'running' && node.attempt && node.attempt.expiresAt <= ctx.now)) return false;
  if (input.result !== undefined) node.result = jobResult(input.result);
  node.status = launch.status === 'cancelling' || node.status === 'cancelling' ? 'cancelled' : 'failed';
  return true;
};

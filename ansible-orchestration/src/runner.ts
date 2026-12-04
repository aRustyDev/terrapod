import { attributes, HttpError, identifier, json, object, resource, type JobResult, type Launch, type Node } from './contracts';
import { credentialToken, type CredentialEnv } from './credentials';
import { Controller, fingerprint } from './store';

export interface Runner { id: string; workspace: string; pool: string }
export type RunnerLifecycle = (ctx: Controller, launch: Launch, node: Node, input: Record<string, unknown>) => boolean;
interface Claim { runner: string; claim: string; attempt: string; launch_id: string; node: string }
const lease = 60_000;

export function jobResult(value: unknown): JobResult {
  const input = object(value);
  if (!Array.isArray(input.targets) || !Array.isArray(input.hosts) || input.targets.length > 10000 || input.hosts.length > 10000) throw new HttpError(422, 'Invalid result');
  const targets = input.targets.map((host: unknown) => identifier(host, 'target'));
  if (new Set(targets).size !== targets.length) throw new HttpError(422, 'Duplicate target');
  const hosts = input.hosts.map((item: unknown): JobResult['hosts'][number] => {
    const row = object(item), host = identifier(row.host, 'host');
    if (row.status !== 'ok' && row.status !== 'changed' && row.status !== 'failed' && row.status !== 'unreachable' && row.status !== 'skipped' && row.status !== 'unreached') throw new HttpError(422, 'Invalid host status');
    return { host, status: row.status };
  });
  if (new Set(hosts.map(h => h.host)).size !== hosts.length || hosts.length !== targets.length || hosts.some(h => !targets.includes(h.host))) throw new HttpError(422, 'Result hosts must match targets');
  return { targets, hosts };
}
async function claimByKey(ctx: Controller, runner: Runner, claim: string) {
  return ctx.db.prepare('SELECT * FROM ansible_claims WHERE runner=? AND claim=?').bind(runner.id, claim).first<Claim>();
}
async function claimByAttempt(ctx: Controller, runner: Runner, id: string) {
  const row = await ctx.db.prepare('SELECT * FROM ansible_claims WHERE attempt=? AND runner=?').bind(id, runner.id).first<Claim>();
  if (!row) throw new HttpError(404, 'Attempt not found');
  return row;
}
function scoped(launch: Launch, claim: Claim, runner: Runner): Node {
  const node = launch.nodes.find(n => n.id === claim.node);
  if (launch.workspace !== runner.workspace || !node || node.job?.pool !== runner.pool || node.attempt?.id !== claim.attempt || node.attempt.runner !== runner.id || node.attempt.claim !== claim.claim) throw new HttpError(404, 'Attempt not found');
  return node;
}
function attemptView(launch: Launch, node: Node, includeJob: boolean) {
  return resource('attempts', node.attempt!.id, { 'launch-id': launch.id, 'node-id': node.id, status: node.status, sequence: node.attempt!.sequence, 'expires-at': new Date(node.attempt!.expiresAt).toISOString(), ...(includeJob ? { job: node.job } : {}) });
}
export async function handleRunner(ctx: Controller, runner: Runner, request: Request, path: string[], lifecycle?: RunnerLifecycle, credentialEnv?: CredentialEnv): Promise<Response | undefined> {
  if (path[0] === 'claims' && path.length === 1 && request.method === 'POST') {
    const data = await attributes(request), key = identifier(data['claim-id'], 'claim-id');
    const launchId = data["launch-id"] === undefined ? null : identifier(data["launch-id"], "launch-id");
    let prior = await claimByKey(ctx, runner, key);
    if (!prior) {
      const candidates = await ctx.db.prepare("SELECT l.id AS launch_id, json_extract(n.value, '$.id') AS node FROM ansible_launches l, json_each(l.state, '$.nodes') n WHERE l.workspace=? AND (? IS NULL OR l.id=?) AND l.status IN ('queued','running','awaiting-approval') AND json_extract(n.value, '$.status')='queued' AND json_extract(n.value, '$.kind')='job' AND json_extract(n.value, '$.job.pool')=? ORDER BY l.created_at, l.id LIMIT 50").bind(runner.workspace, launchId, launchId, runner.pool).all<{launch_id:string;node:string}>();
      for (const candidate of candidates.results) {
        const attempt = crypto.randomUUID();
        try {
          const launch = await ctx.mutateLaunch(candidate.launch_id, 'attempt.claimed', state => {
            const node = state.nodes.find(n => n.id === candidate.node);
            if (state.workspace !== runner.workspace || !node || node.kind !== 'job' || node.status !== 'queued' || node.job?.pool !== runner.pool || !['queued', 'running', 'awaiting-approval'].includes(state.status)) return false;
            node.status = 'running'; node.attempt = { id: attempt, runner: runner.id, claim: key, expiresAt: ctx.now + lease, sequence: 0 };
            return true;
          }, undefined, (state, mutation) => [ctx.db.prepare('INSERT INTO ansible_claims (runner, claim, attempt, launch_id, node) SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM ansible_launches WHERE id=? AND mutation=?)').bind(runner.id, key, attempt, state.id, candidate.node, state.id, mutation)]);
          if (launch.nodes.some(n => n.attempt?.id === attempt)) { prior = { runner: runner.id, claim: key, attempt, launch_id: launch.id, node: candidate.node }; break; }
        } catch (error) {
          prior = await claimByKey(ctx, runner, key);
          if (!prior) throw error;
          break;
        }
      }
    }
    if (!prior) prior = await claimByKey(ctx, runner, key);
    if (!prior) return new Response(null, { status: 204 });
    if (launchId !== null && prior.launch_id !== launchId) throw new HttpError(409, "Claim key was used for a different launch");
    const launch = await ctx.getLaunch(prior.launch_id), node = scoped(launch, prior, runner);
    const active = node.status === 'running' && node.attempt!.expiresAt > ctx.now;
    const view = attemptView(launch, node, active);
    if (active && node.job?.credentials.some(pin => pin.digest) && credentialEnv) view.attributes['credential-token'] = await credentialToken(credentialEnv, launch, node, runner);
    return json({ data: view });
  }
  if (path[0] !== 'attempts') return undefined;
  if (path.length < 2 || path.length > 3) throw new HttpError(404, 'Not found');
  const claim = await claimByAttempt(ctx, runner, identifier(path[1], 'attempt id'));
  if (path.length === 2 && request.method === 'GET') {
    const launch = await ctx.getLaunch(claim.launch_id), node = scoped(launch, claim, runner);
    return json({ data: attemptView(launch, node, false) });
  }
  if (path.length !== 3 || path[2] !== 'events' || request.method !== 'POST') throw new HttpError(404, 'Not found');
  const input = await attributes(request);
  const sequence = input.sequence;
  if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) throw new HttpError(422, 'Invalid event sequence');
  if (input.kind !== 'heartbeat' && input.kind !== 'result' && input.kind !== 'stopped') throw new HttpError(422, 'Invalid event kind');
  let result: JobResult | undefined;
  if (input.kind === 'result') {
    if (input.status !== 'succeeded' && input.status !== 'failed') throw new HttpError(422, 'Invalid result status');
    result = jobResult(input.result);
    if (input.status === 'succeeded' && result.hosts.some(host => ['failed', 'unreachable', 'unreached'].includes(host.status))) throw new HttpError(422, 'Successful result contains unfinished hosts');
  }
  const hash = await fingerprint(input);
  const launch = await ctx.mutateLaunch(claim.launch_id, 'attempt.' + input.kind, state => {
    const node = scoped(state, claim, runner), attempt = node.attempt!;
    if (sequence === (attempt.sequence ?? 0)) {
      if (attempt.eventHash !== hash) throw new HttpError(409, 'Event sequence was used for different content');
      return false;
    }
    if (sequence !== (attempt.sequence ?? 0) + 1) throw new HttpError(409, 'Event sequence out of order');
    if (lifecycle?.(ctx, state, node, input)) { attempt.sequence = sequence; attempt.eventHash = hash; return true; }
    if (input.kind === 'stopped') throw new HttpError(409, 'Attempt is not stopping');
    if (node.status !== 'running' || attempt.expiresAt <= ctx.now) throw new HttpError(409, 'Attempt is not active');
    attempt.sequence = sequence; attempt.eventHash = hash;
    if (input.kind === 'heartbeat') attempt.expiresAt = ctx.now + lease;
    else { node.status = input.status as 'succeeded' | 'failed'; node.result = result; }
    return true;
  });
  return json({ data: attemptView(launch, scoped(launch, claim, runner), false) });
}

export async function runnerAttempt(ctx: Controller, runner: Runner, id: string) {
  const claim = await claimByAttempt(ctx, runner, id);
  const launch = await ctx.getLaunch(claim.launch_id);
  return { launch, node: scoped(launch, claim, runner) };
}

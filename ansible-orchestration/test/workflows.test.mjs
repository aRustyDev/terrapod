import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
const result = await build({ entryPoints: ['src/workflows.ts'], bundle: true, format: 'esm', platform: 'node', write: false });
const { advanceWorkflow, prepareWorkflow, handleWorkflow } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));
const node = (id, status = 'pending', extra = {}) => ({ id, name: id, kind: 'job', status, ...extra });
const launch = (nodes, edges = [], status = 'queued') => ({ id: 'l', workspace: 'w', actor: 'alice', target: { id: 't', kind: 'workflow-templates', revision: 1 }, createdAt: 0, revision: 1, status, nodes, edges, answers: {} });

test('branches propagate and joins wait or proceed according to their policy', () => {
  const l = launch([node('a', 'succeeded'), node('b', 'running'), node('any', 'pending', { join: 'any' }), node('all', 'pending', { join: 'all' }), node('failed')], [
    { from: 'a', to: 'any', on: 'success' }, { from: 'b', to: 'any', on: 'success' }, { from: 'a', to: 'all', on: 'always' }, { from: 'b', to: 'all', on: 'failure' }, { from: 'a', to: 'failed', on: 'failure' },
  ]);
  advanceWorkflow(l, 1); assert.equal(l.nodes[2].status, 'pending'); assert.equal(l.nodes[3].status, 'pending'); assert.equal(l.nodes[4].status, 'skipped');
  l.nodes[1].status = 'failed'; advanceWorkflow(l, 2); assert.equal(l.nodes[2].status, 'queued'); assert.equal(l.nodes[3].status, 'queued');
});

test('approval deadlines persist across advancement and cancellation prevents expansion', () => {
  const l = launch([node('gate', 'pending', { kind: 'approval', timeoutMs: 100 }), node('next')], [{ from: 'gate', to: 'next', on: 'failure' }]);
  advanceWorkflow(l, 10); assert.equal(l.nodes[0].deadline, 110); advanceWorkflow(l, 80); assert.equal(l.nodes[0].deadline, 110);
  advanceWorkflow(l, 110); assert.equal(l.nodes[0].status, 'timed-out'); assert.equal(l.nodes[1].status, 'queued');
  const cancelled = launch([node('x')], [], 'cancelling'); advanceWorkflow(cancelled, 1); assert.equal(cancelled.nodes[0].status, 'pending');
});

test('cycles and cross-workspace references are rejected before launch', async () => {
  const template = { id: 'w', workspace: 'one', kind: 'workflow-templates', revision: 1, attributes: { name: 'workflow', nodes: [{ id: 'a', kind: 'job', 'template-id': 'j' }, { id: 'b', kind: 'approval' }], edges: [{ from: 'a', to: 'b', on: 'always' }, { from: 'b', to: 'a', on: 'success' }] } };
  const ctx = { getDefinitions: async () => [] };
  await assert.rejects(prepareWorkflow(ctx, template, {}), { status: 422 });
  template.attributes.edges.pop(); await assert.rejects(prepareWorkflow(ctx, template, {}), { status: 422 });
});

test('approval requires a different authorized actor and same decision can replay', async () => {
  const l = launch([node('gate', 'awaiting-approval', { kind: 'approval', deadline: 100 })], [], 'awaiting-approval');
  const ctx = { actor: 'alice', now: 50, async mutateLaunch(id, action, fn, capability) { assert.equal(capability, 'ansible:approve'); fn(l); return l; } };
  const request = new Request('https://example.test', { method: 'POST' }); const path = ['launches', 'l', 'nodes', 'gate', 'actions', 'approve'];
  await assert.rejects(handleWorkflow(ctx, request, path), { status: 403 });
  ctx.actor = 'bob'; assert.equal((await handleWorkflow(ctx, request, path)).status, 200); assert.equal(l.nodes[0].decision.actor, 'bob');
  assert.equal((await handleWorkflow(ctx, request, path)).status, 200);
});


test('handled failures do not fail the aggregate and unhandled failures do', () => {
  const handled = launch([node('a', 'failed'), node('b', 'succeeded')], [{ from: 'a', to: 'b', on: 'failure' }]);
  advanceWorkflow(handled, 1); assert.equal(handled.status, 'succeeded');
  const unhandled = launch([node('a', 'failed')]); advanceWorkflow(unhandled, 1); assert.equal(unhandled.status, 'failed');
});

test('workflow maps only explicitly mapped answers and records template revision', async () => {
  const wf = { id: 'wf', workspace: 'w', kind: 'workflow-templates', revision: 1, attributes: { name: 'Workflow', survey: [{ name: 'source', type: 'string' }, { name: 'same', type: 'string' }], nodes: [{ id: 'a', kind: 'job', 'template-id': 'j', 'answer-mapping': { target: 'source' } }], edges: [] } };
  const job = { id: 'j', workspace: 'w', kind: 'job-templates', revision: 7, attributes: { name: 'Job', project: 'p', 'source-revision': 'main', playbook: 'main.yml', inventory: 'i', image: 'img', pool: 'pool', credentials: [], survey: [{ name: 'target', type: 'string' }, { name: 'same', type: 'string', default: 'default' }] } };
  const ctx = { getDefinitions: async () => [job], resolveJob: async () => ({ project: 'p', commit: 'c', source: 's', playbook: 'main.yml', inventory: { id: 'i', version: '1', digest: 'd' }, image: 'img', pool: 'pool', credentials: [] }) };
  const plan = await prepareWorkflow(ctx, wf, { source: 'mapped', same: 'ignored' });
  assert.deepEqual(plan.nodes[0].template, { id: 'j', revision: 7 }); assert.deepEqual({ ...plan.nodes[0].job.answers }, { target: 'mapped', same: 'default' }); assert.equal(plan.nodes[0].join, 'any');
  wf.attributes.nodes[0]['answer-mapping'] = { unknown: 'source' }; await assert.rejects(prepareWorkflow(ctx, wf, {}), { status: 422 });
});

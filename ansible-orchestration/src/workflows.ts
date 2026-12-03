import { attributes, collection, definitionResource, HttpError, identifier, json, launchResource, object, pagination, resource } from './contracts';
import type { Context, Definition, Edge, Launch, LaunchPlan, Node, NodeStatus } from './contracts';
import { pinJob, effectiveAnswers, validateSurvey } from './manual';

const terminal = new Set<NodeStatus>(['succeeded', 'failed', 'denied', 'timed-out', 'skipped', 'cancelled']);
const failure = new Set<NodeStatus>(['failed', 'denied', 'timed-out', 'cancelled']);
const MAX_NODES = 100;

function graph(attrs: Record<string, unknown>): { nodes: Record<string, unknown>[]; edges: Edge[] } {
  if (Object.keys(attrs).some(key => !['name', 'nodes', 'edges', 'survey'].includes(key))) throw new HttpError(422, 'Unknown workflow attribute');
  if (typeof attrs.name !== 'string' || !attrs.name.trim() || attrs.name !== attrs.name.trim() || attrs.name.length > 256 || /[\x00-\x1f\x7f]/.test(attrs.name)) throw new HttpError(422, 'Invalid workflow name');
  if (!Array.isArray(attrs.nodes) || attrs.nodes.length === 0 || attrs.nodes.length > MAX_NODES || !Array.isArray(attrs.edges) || attrs.edges.length > MAX_NODES * MAX_NODES) throw new HttpError(422, 'Invalid workflow graph');
  const nodes = attrs.nodes.map(object);
  const ids = new Set<string>();
  for (const node of nodes) {
    if (Object.keys(node).some(key => !['id', 'kind', 'name', 'join', 'template-id', 'timeout-ms', 'answer-mapping'].includes(key))) throw new HttpError(422, 'Unknown node attribute');
    const id = identifier(node.id, 'node id');
    if (ids.has(id)) throw new HttpError(422, 'Duplicate workflow node');
    ids.add(id);
    if (node.kind !== 'job' && node.kind !== 'approval') throw new HttpError(422, 'Invalid node kind');
    if (node.name !== undefined && (typeof node.name !== 'string' || node.name.length > 200)) throw new HttpError(422, 'Invalid node name');
    if (node.join !== undefined && node.join !== 'any' && node.join !== 'all') throw new HttpError(422, 'Invalid node join');
    if (node.kind === 'job') {
      identifier(node['template-id'], 'job template id');
      if (node['timeout-ms'] !== undefined) throw new HttpError(422, 'Job cannot have an approval timeout');
      const mapping = object(node['answer-mapping'] ?? {});
      for (const [question, source] of Object.entries(mapping)) { identifier(question, 'job question'); identifier(source, 'workflow question'); }
    } else if (node['template-id'] !== undefined || node['answer-mapping'] !== undefined) throw new HttpError(422, 'Approval cannot reference a job template');
    if (node.kind === 'approval' && node['timeout-ms'] !== undefined && (!Number.isSafeInteger(node['timeout-ms']) || (node['timeout-ms'] as number) <= 0 || (node['timeout-ms'] as number) > 31536000000)) throw new HttpError(422, 'Invalid approval timeout');
  }
  const edges: Edge[] = attrs.edges.map(value => {
    const e = object(value);
    if (Object.keys(e).some(key => !['from', 'to', 'on'].includes(key))) throw new HttpError(422, 'Unknown edge attribute');
    if (typeof e.from !== 'string' || typeof e.to !== 'string' || !ids.has(e.from) || !ids.has(e.to) || e.from === e.to || (e.on !== 'success' && e.on !== 'failure' && e.on !== 'always')) throw new HttpError(422, 'Invalid workflow edge');
    return { from: e.from, to: e.to, on: e.on };
  });
  const seen = new Set<string>();
  for (const edge of edges) { const key = `${edge.from}\0${edge.to}`; if (seen.has(key)) throw new HttpError(422, 'Duplicate workflow edge'); seen.add(key); }
  const visited = new Set<string>(); const visiting = new Set<string>();
  function visit(id: string): void { if (visiting.has(id)) throw new HttpError(422, 'Workflow graph contains a cycle'); if (visited.has(id)) return; visiting.add(id); for (const edge of edges) if (edge.from === id) visit(edge.to); visiting.delete(id); visited.add(id); }
  for (const id of ids) visit(id);
  return { nodes, edges };
}

async function loadGraph(ctx: Context, workspace: string, attrs: Record<string, unknown>) {
  const parsed = graph(attrs);
  const ids = [...new Set(parsed.nodes.filter(node => node.kind === 'job').map(node => node['template-id'] as string))];
  const jobs = ids.length ? await ctx.getDefinitions('job-templates', workspace, ids) : [];
  const templates = new Map(jobs.map(job => [job.id, job]));
  if (templates.size !== ids.length) throw new HttpError(422, 'Workflow references an unavailable job template');
  const workflowQuestions = new Set(validateSurvey(attrs.survey ?? []).map(q => q.name));
  for (const node of parsed.nodes) if (node.kind === 'job') {
    const template = templates.get(node['template-id'] as string)!;
    const jobQuestions = new Set(validateSurvey(template.attributes.survey ?? []).map(q => q.name));
    for (const [destination, source] of Object.entries(object(node['answer-mapping'] ?? {}))) {
      if (!jobQuestions.has(destination) || !workflowQuestions.has(source as string)) throw new HttpError(422, 'Invalid answer mapping');
    }
  }
  return { ...parsed, templates };
}

export async function prepareWorkflow(ctx: Context, definition: Definition, answers: unknown): Promise<LaunchPlan> {
  const { nodes: spec, edges, templates } = await loadGraph(ctx, definition.workspace, definition.attributes);
  const effective = effectiveAnswers(definition.attributes.survey, answers);
  const definitions = [definition, ...templates.values()];
  const nodes: Node[] = [];
  for (const item of spec) {
    const node: Node = { id: item.id as string, kind: item.kind as Node['kind'], name: (item.name as string | undefined) ?? item.id as string, status: 'pending', join: (item.join as Node['join']) ?? 'any' };
    if (node.kind === 'job') {
      const template = templates.get(item['template-id'] as string)!;
      node.template = { id: template.id, revision: template.revision };
      const mapping = object(item['answer-mapping'] ?? {});
      const jobAnswers: Record<string, unknown> = {};
      for (const [destination, source] of Object.entries(mapping)) if (Object.prototype.hasOwnProperty.call(effective, source as string)) jobAnswers[destination] = effective[source as string];
      node.job = await pinJob(ctx, template, jobAnswers);
    } else if (item['timeout-ms'] !== undefined) node.timeoutMs = item['timeout-ms'] as number;
    nodes.push(node);
  }
  return { target: definition, definitions, nodes, edges, answers: effective };
}

export function advanceWorkflow(launch: Launch, now: number): void {
  if (launch.status === 'cancelling' || launch.status === 'cancelled' || launch.status === 'reconciling') return;
  const byId = new Map(launch.nodes.map(node => [node.id, node]));
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of launch.nodes) {
      if (node.status === 'awaiting-approval' && node.deadline !== undefined && now >= node.deadline) { node.status = 'timed-out'; changed = true; }
      if (node.status !== 'pending') continue;
      const incoming = launch.edges.filter(edge => edge.to === node.id);
      const matched = (edge: Edge): boolean => { const state = byId.get(edge.from)?.status; return state !== undefined && terminal.has(state) && state !== 'skipped' && (edge.on === 'always' || (edge.on === 'success' ? state === 'succeeded' : failure.has(state))); };
      const settled = (edge: Edge): boolean => { const state = byId.get(edge.from)?.status; return state !== undefined && terminal.has(state); };
      const ready = incoming.length === 0 || (incoming.every(settled) && ((node.join ?? 'any') === 'any' ? incoming.some(matched) : incoming.every(matched)));
      if (ready) {
        node.status = node.kind === 'approval' ? 'awaiting-approval' : 'queued';
        if (node.kind === 'approval' && node.timeoutMs !== undefined && node.deadline === undefined) node.deadline = now + node.timeoutMs;
        changed = true;
      } else if (incoming.every(settled)) { node.status = 'skipped'; changed = true; }
    }
  }
  if (launch.nodes.every(node => terminal.has(node.status))) launch.status = launch.nodes.some(node => failure.has(node.status) && !launch.edges.some(edge => edge.from === node.id && (edge.on === 'failure' || edge.on === 'always'))) ? 'failed' : 'succeeded';
  else if (launch.nodes.some(node => node.status === 'running')) launch.status = 'running';
  else if (launch.nodes.some(node => node.status === 'queued')) launch.status = 'queued';
  else if (launch.nodes.some(node => node.status === 'awaiting-approval')) launch.status = 'awaiting-approval';
}

export async function handleWorkflow(ctx: Context, request: Request, path: string[]): Promise<Response | undefined> {
  if (path[0] === 'workflow-templates') {
    const id = path[1];
    if (!id && path.length === 1 && request.method === 'GET') {
      const workspace = identifier(new URL(request.url).searchParams.get('workspace-id'), 'workspace id'); await ctx.require(workspace, 'run:read');
      const page = pagination(new URL(request.url)); return collection(await ctx.listDefinitions('workflow-templates', workspace, page), page, definitionResource);
    }
    if (!id && path.length === 1 && request.method === 'POST') {
      const attrs = await attributes(request); const workspace = identifier(attrs['workspace-id'], 'workspace id'); await ctx.require(workspace, 'ansible:manage');
      const { ['workspace-id']: _, ...body } = attrs; await loadGraph(ctx, workspace, body);
      return json({ data: definitionResource(await ctx.createDefinition('workflow-templates', workspace, body)) }, 201);
    }
    if (!id) return undefined;
    const definition = await ctx.getDefinition('workflow-templates', identifier(id, 'workflow template id'), path.length === 3 && path[2] === 'launch' && request.method === 'POST');
    if (path.length === 3 && path[2] === 'survey') {
      if (request.method === 'GET') { await ctx.require(definition.workspace, 'run:read'); return json({ data: resource('surveys', id, { questions: validateSurvey(definition.attributes.survey ?? []), revision: definition.revision }) }); }
      if (request.method === 'PUT') {
        await ctx.require(definition.workspace, 'ansible:manage'); const attrs = await attributes(request);
        if (Object.keys(attrs).some(key => key !== 'questions' && key !== 'revision')) throw new HttpError(422, 'Unknown survey attribute');
        if (attrs.revision !== undefined && attrs.revision !== definition.revision) throw new HttpError(409, 'Workflow revision mismatch');
        const body = { ...definition.attributes, survey: validateSurvey(attrs.questions) }; await loadGraph(ctx, definition.workspace, body);
        const updated = await ctx.updateDefinition(definition, body);
        return json({ data: resource('surveys', id, { questions: updated.attributes.survey, revision: updated.revision }) });
      }
    }
    if (path.length === 3 && path[2] === 'launch' && request.method === 'POST') {
      await ctx.require(definition.workspace, 'run:apply'); const attrs = await attributes(request);
      if (Object.keys(attrs).some(key => key !== 'answers')) throw new HttpError(422, 'Unknown launch attribute');
      const result = await ctx.manualLaunch(request, definition, attrs.answers);
      const response = json({ data: launchResource(result.launch), meta: { replayed: result.replayed } }, result.replayed ? 200 : 201);
      response.headers.set('location', '/api/v1/ansible/launches/' + encodeURIComponent(result.launch.id));
      response.headers.set('idempotency-replayed', String(result.replayed)); return response;
    }
    if (path.length === 2 && request.method === 'GET') { await ctx.require(definition.workspace, 'run:read'); return json({ data: definitionResource(definition) }); }
    if (path.length === 2 && request.method === 'PATCH') {
      await ctx.require(definition.workspace, 'ansible:manage'); const attrs = await attributes(request);
      if (attrs.revision !== undefined && attrs.revision !== definition.revision) throw new HttpError(409, 'Workflow revision mismatch');
      if (attrs['workspace-id'] !== undefined && attrs['workspace-id'] !== definition.workspace) throw new HttpError(422, 'Workspace cannot be changed');
      const { revision: _, ['workspace-id']: __, ...updates } = attrs; const body = { ...definition.attributes, ...updates }; await loadGraph(ctx, definition.workspace, body);
      return json({ data: definitionResource(await ctx.updateDefinition(definition, body)) });
    }
    if (path.length === 2 && request.method === 'DELETE') { await ctx.require(definition.workspace, 'ansible:manage'); await ctx.archiveDefinition(definition); return new Response(null, { status: 204 }); }
  }
  if (path[0] === 'launches' && path[1] && path[2] === 'nodes' && path[3] && path[4] === 'actions' && (path[5] === 'approve' || path[5] === 'deny') && path.length === 6 && request.method === 'POST') {
    const action = path[5]; const nodeId = identifier(path[3], 'node id');
    const launch = await ctx.mutateLaunch(path[1], `approval:${action}`, current => {
      if (current.actor === ctx.actor) throw new HttpError(403, 'Launcher cannot approve their own workflow');
      const node = current.nodes.find(item => item.id === nodeId);
      if (!node || node.kind !== 'approval') throw new HttpError(404, 'Approval node not found');
      if (node.decision?.actor === ctx.actor && node.decision.action === action) return false;
      if (current.status === 'cancelling' || current.status === 'cancelled' || current.status === 'reconciling') throw new HttpError(409, 'Workflow is not accepting approvals');
      if (node.status !== 'awaiting-approval' || (node.deadline !== undefined && ctx.now >= node.deadline)) throw new HttpError(409, 'Approval is no longer pending');
      node.decision = { actor: ctx.actor, at: ctx.now, action }; node.status = action === 'approve' ? 'succeeded' : 'denied'; advanceWorkflow(current, ctx.now); return true;
    }, 'ansible:approve');
    return json({ data: launchResource(launch) });
  }
  return undefined;
}

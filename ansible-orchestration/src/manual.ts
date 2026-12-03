import { attributes, collection, definitionResource, HttpError, identifier, json, launchResource, object, pagination } from './contracts';
import type { Context, Definition, JobSelectors, Launch, LaunchPlan, PinnedJob, SurveyValue } from './contracts';

type Question = { name: string; type: 'string' | 'integer' | 'number' | 'boolean' | 'choice'; required?: boolean; default?: SurveyValue; choices?: string[] };
const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const scalar = (q: Question, v: unknown): v is SurveyValue => {
  if (q.type === 'boolean') return typeof v === 'boolean';
  if (q.type === 'integer') return typeof v === 'number' && Number.isSafeInteger(v);
  if (q.type === 'number') return typeof v === 'number' && Number.isFinite(v);
  if (typeof v !== 'string' || v.length > 4096) return false;
  return q.type !== 'choice' || !!q.choices?.includes(v);
};
export function validateSurvey(value: unknown): Question[] {
  if (!Array.isArray(value) || value.length > 100) throw new HttpError(422, 'Survey must be an array of at most 100 questions');
  const names = new Set<string>();
  const result = value.map(raw => {
    const x = object(raw);
    for (const key of Object.keys(x)) if (!['name', 'type', 'required', 'default', 'choices'].includes(key)) throw new HttpError(422, 'Unknown survey field: ' + key);
    const name = identifier(x.name, 'survey question name');
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || names.has(name)) throw new HttpError(422, 'Invalid or duplicate survey question name');
    names.add(name);
    if (typeof x.type !== 'string' || !['string', 'integer', 'number', 'boolean', 'choice'].includes(x.type)) throw new HttpError(422, 'Invalid survey question type');
    if (x.required !== undefined && typeof x.required !== 'boolean') throw new HttpError(422, 'Invalid survey required flag');
    const q = { name, type: x.type, ...(x.required !== undefined ? { required: x.required } : {}), ...(own(x, 'default') ? { default: x.default } : {}) } as Question;
    if (q.type === 'choice') {
      if (!Array.isArray(x.choices) || !x.choices.length || x.choices.length > 100 || x.choices.some(c => typeof c !== 'string' || c.length > 1024) || new Set(x.choices).size !== x.choices.length) throw new HttpError(422, 'Invalid survey choices');
      q.choices = [...x.choices] as string[];
    } else if (x.choices !== undefined) throw new HttpError(422, 'Choices require choice type');
    if (own(x, 'default') && !scalar(q, x.default)) throw new HttpError(422, 'Invalid survey default for ' + name);
    return q;
  });
  if (JSON.stringify(result).length > 32768) throw new HttpError(422, 'Survey is too large');
  return result;
}
export function effectiveAnswers(survey: unknown, answers: unknown): Record<string, SurveyValue> {
  const questions = validateSurvey(survey ?? []);
  const supplied = answers === undefined || answers === null ? {} : object(answers);
  if (JSON.stringify(supplied).length > 32768) throw new HttpError(422, 'Survey answers are too large');
  const allowed = new Set(questions.map(q => q.name));
  for (const key of Object.keys(supplied)) if (!allowed.has(key)) throw new HttpError(422, 'Unknown survey answer: ' + key);
  const result: Record<string, SurveyValue> = Object.create(null);
  for (const q of questions) {
    const v = own(supplied, q.name) ? supplied[q.name] : q.default;
    if (v === undefined) { if (q.required) throw new HttpError(422, 'Missing survey answer: ' + q.name); continue; }
    if (!scalar(q, v)) throw new HttpError(422, 'Invalid survey answer: ' + q.name);
    result[q.name] = v;
  }
  if (JSON.stringify(result).length > 32768) throw new HttpError(422, 'Survey answers are too large');
  return result;
}
function text(value: unknown, field: string, max = 512): string {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw new HttpError(422, 'Invalid ' + field);
  return value;
}
function selectors(workspace: string, a: Record<string, unknown>): JobSelectors {
  const playbook = text(a.playbook, 'playbook');
  if (playbook.startsWith('/') || playbook.includes('\\') || playbook.split('/').some(p => !p || p === '.' || p === '..')) throw new HttpError(422, 'Invalid playbook path');
  if (!Array.isArray(a.credentials) || a.credentials.length > 64) throw new HttpError(422, 'Invalid credentials');
  const credentials = a.credentials.map(c => identifier(c, 'credential'));
  if (new Set(credentials).size !== credentials.length) throw new HttpError(422, 'Duplicate credential');
  return { workspace, project: text(a.project, 'project'), revision: text(a['source-revision'], 'source-revision'), playbook, inventory: text(a.inventory, 'inventory'), image: text(a.image, 'image'), pool: text(a.pool, 'pool'), credentials };
}
function normalize(workspace: string, raw: Record<string, unknown>): Record<string, unknown> {
  const a = { ...raw };
  const allowed = ['name', 'project', 'source-revision', 'playbook', 'inventory', 'image', 'pool', 'credentials', 'survey'];
  for (const key of Object.keys(a)) if (!allowed.includes(key)) throw new HttpError(422, 'Unknown job template attribute: ' + key);
  a.name = text(a.name, 'name', 256);
  a.survey = validateSurvey(a.survey ?? []);
  const s = selectors(workspace, a);
  return { name: a.name, project: s.project, 'source-revision': s.revision, playbook: s.playbook, inventory: s.inventory, image: s.image, pool: s.pool, credentials: s.credentials, survey: a.survey };
}
export async function pinJob(ctx: Context, template: Definition, answers: unknown): Promise<PinnedJob> {
  if (template.kind !== 'job-templates') throw new HttpError(422, 'Expected job template');
  const a = normalize(template.workspace, template.attributes);
  const effective = effectiveAnswers(a.survey, answers);
  const resolved = await ctx.resolveJob(selectors(template.workspace, a));
  return { ...resolved, answers: effective };
}
export async function prepareJob(ctx: Context, definition: Definition, answers: unknown): Promise<LaunchPlan> {
  const job = await pinJob(ctx, definition, answers);
  return { target: definition, definitions: [definition], nodes: [{ id: 'job', kind: 'job', name: String(definition.attributes.name), status: 'pending', job }], edges: [], answers: job.answers };
}
async function permission(ctx: Context, workspace: string, capability: 'run:cancel' | 'ansible:approve'): Promise<boolean> {
  try { await ctx.require(workspace, capability); return true; } catch (error) { if (error instanceof HttpError && (error.status === 403 || error.status === 404)) return false; throw error; }
}
async function launchView(ctx: Context, launch: Launch) {
  const [cancel, approve] = await Promise.all([permission(ctx, launch.workspace, 'run:cancel'), permission(ctx, launch.workspace, 'ansible:approve')]);
  return launchResource(launch, { 'can-cancel': cancel && !['succeeded', 'failed', 'cancelled'].includes(launch.status), 'can-approve': approve && launch.actor !== ctx.actor && launch.nodes.some(n => n.status === 'awaiting-approval') });
}
export async function handleManual(ctx: Context, request: Request, path: string[]): Promise<Response | undefined> {
  const method = request.method;
  const url = new URL(request.url);
  if (path[0] === 'launches' && path.length <= 2 && method === 'GET') {
    if (path.length === 1) {
      const workspace = identifier(url.searchParams.get('workspace-id'), 'workspace-id');
      await ctx.require(workspace, 'run:read');
      const page = pagination(url);
      return collection(await ctx.listLaunches(workspace, page), page, item => launchResource(item));
    }
    const launch = await ctx.getLaunch(identifier(path[1], 'launch id'));
    await ctx.require(launch.workspace, 'run:read');
    return json({ data: await launchView(ctx, launch) });
  }
  if (path[0] !== 'job-templates' || path.length > 3) return undefined;
  if (path.length === 1) {
    if (method === 'GET') {
      const workspace = identifier(url.searchParams.get('workspace-id'), 'workspace-id');
      await ctx.require(workspace, 'run:read');
      const page = pagination(url);
      return collection(await ctx.listDefinitions('job-templates', workspace, page), page, definitionResource);
    }
    if (method === 'POST') {
      const raw = await attributes(request);
      const workspace = identifier(raw['workspace-id'], 'workspace-id');
      await ctx.require(workspace, 'ansible:manage');
      delete raw['workspace-id'];
      if (typeof raw.revision === 'string' && raw['source-revision'] === undefined) { raw['source-revision'] = raw.revision; delete raw.revision; }
      const item = await ctx.createDefinition('job-templates', workspace, normalize(workspace, raw));
      return json({ data: definitionResource(item) }, 201);
    }
    return undefined;
  }
  const item = await ctx.getDefinition('job-templates', identifier(path[1], 'template id'), path[2] === 'launch' && method === 'POST');
  if (path.length === 2) {
    if (method === 'GET') { await ctx.require(item.workspace, 'run:read'); return json({ data: definitionResource(item) }); }
    if (method === 'DELETE') { await ctx.require(item.workspace, 'ansible:manage'); await ctx.archiveDefinition(item); return new Response(null, { status: 204 }); }
    if (method === 'PATCH') {
      await ctx.require(item.workspace, 'ansible:manage');
      const raw = await attributes(request);
      if (raw.revision !== undefined) {
        if (!Number.isSafeInteger(raw.revision) || raw.revision !== item.revision) throw new HttpError(409, 'Template revision changed');
        delete raw.revision;
      }
      const updated = await ctx.updateDefinition(item, normalize(item.workspace, { ...item.attributes, ...raw }));
      return json({ data: definitionResource(updated) });
    }
    return undefined;
  }
  if (path[2] === 'survey') {
    if (method === 'GET') { await ctx.require(item.workspace, 'run:read'); return json({ data: { type: 'surveys', id: item.id, attributes: { questions: validateSurvey(item.attributes.survey ?? []) } } }); }
    if (method === 'PUT') {
      await ctx.require(item.workspace, 'ansible:manage');
      const raw = await attributes(request);
      for (const key of Object.keys(raw)) if (key !== 'questions' && key !== 'revision') throw new HttpError(422, 'Unknown survey attribute: ' + key);
      if (raw.revision !== undefined && raw.revision !== item.revision) throw new HttpError(409, 'Template revision changed');
      const updated = await ctx.updateDefinition(item, normalize(item.workspace, { ...item.attributes, survey: validateSurvey(raw.questions) }));
      return json({ data: { type: 'surveys', id: item.id, attributes: { questions: updated.attributes.survey, revision: updated.revision } } });
    }
  }
  if (path[2] === 'launch' && method === 'POST') {
    await ctx.require(item.workspace, 'run:apply');
    const raw = await attributes(request);
    for (const key of Object.keys(raw)) if (key !== 'answers') throw new HttpError(422, 'Unknown launch attribute: ' + key);
    const result = await ctx.manualLaunch(request, item, raw.answers);
    const response = json({ data: await launchView(ctx, result.launch), meta: { replayed: result.replayed } }, result.replayed ? 200 : 201);
    response.headers.set('location', '/api/v1/ansible/launches/' + encodeURIComponent(result.launch.id));
    response.headers.set('idempotency-replayed', String(result.replayed));
    return response;
  }
  return undefined;
}

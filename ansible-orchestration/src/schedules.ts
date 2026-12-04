import { attributes, collection, HttpError, identifier, json, object, pagination, resource, type Context, type Kind } from './contracts';
import { nextOccurrence, validateSchedule } from './cron';

interface Schedule {
  id: string; workspace: string; target_kind: Kind; target_id: string; owner: string;
  cron: string; timezone: string; answers: string; enabled: number; version: number;
  created_at: number; next_at: number | null; last_at: number | null; archived: number; blocked: string | null;
}
function view(s: Schedule) {
  return resource('schedules', s.id, { 'workspace-id': s.workspace, 'target-kind': s.target_kind, 'target-id': s.target_id, owner: s.owner, cron: s.cron, timezone: s.timezone, answers: JSON.parse(s.answers), enabled: !!s.enabled, version: s.version, 'created-at': new Date(s.created_at).toISOString(), 'next-at': s.next_at === null ? null : new Date(s.next_at).toISOString(), 'last-at': s.last_at === null ? null : new Date(s.last_at).toISOString(), blocked: s.blocked });
}
function check(expression: unknown, zone: unknown): asserts expression is string {
  if (typeof expression !== 'string' || typeof zone !== 'string' || !zone || expression.length > 256 || zone.length > 128) throw new HttpError(422, 'Invalid cron or timezone');
  try { validateSchedule(expression, zone); } catch (e) { throw new HttpError(422, e instanceof Error ? e.message : 'Invalid schedule'); }
}
async function get(ctx: Context, id: string): Promise<Schedule> {
  const row = await ctx.db.prepare('SELECT * FROM ansible_schedules WHERE id = ? AND archived=0').bind(id).first<Schedule>();
  if (!row) throw new HttpError(404, 'Schedule not found');
  return row;
}
function allowed(data: Record<string, unknown>, keys: string[]) {
  if (Object.keys(data).some(key => !keys.includes(key))) throw new HttpError(422, 'Unknown schedule attribute');
}
function fields(data: Record<string, unknown>, old?: Schedule) {
  const cron = Object.hasOwn(data, 'cron') ? data.cron : old?.cron, timezone = Object.hasOwn(data, 'timezone') ? data.timezone : (old?.timezone ?? 'UTC');
  check(cron, timezone);
  const enabled = Object.hasOwn(data, 'enabled') ? data.enabled : (old ? !!old.enabled : false);
  if (typeof enabled !== 'boolean') throw new HttpError(422, 'Invalid enabled');
  const answers = data.answers === undefined ? (old ? JSON.parse(old.answers) : {}) : object(data.answers);
  return { cron, timezone: timezone as string, enabled, answers };
}
export async function handleSchedules(ctx: Context, request: Request, path: string[]): Promise<Response | undefined> {
  if (path[0] !== 'schedules') return undefined;
  if (path.length > 2) throw new HttpError(404, 'Not found');
  if (path.length === 1 && request.method === 'POST') {
    const data = await attributes(request), workspace = identifier(data['workspace-id'], 'workspace-id');
    allowed(data, ['workspace-id', 'target-kind', 'target-id', 'cron', 'timezone', 'answers', 'enabled']);
    const kind = data['target-kind'];
    if (kind !== 'job-templates' && kind !== 'workflow-templates') throw new HttpError(422, 'Invalid target-kind');
    const id = identifier(data['target-id'], 'target-id');
    await ctx.require(workspace, 'ansible:manage');
    const target = await ctx.getDefinition(kind, id);
    if (target.workspace !== workspace) throw new HttpError(404, 'Target not found');
    const f = fields(data);
    await ctx.prepareTarget(target, f.answers);
    if (f.enabled) await ctx.require(workspace, 'run:apply');
    const scheduleId = crypto.randomUUID(), next = nextOccurrence(f.cron, f.timezone, ctx.now);
    if (next === null) throw new HttpError(422, 'Cron has no occurrence in the supported horizon');
    const manage = ctx.grantCheck(workspace, 'ansible:manage');
    const apply = f.enabled ? ctx.grantCheck(workspace, 'run:apply') : null;
    const inserted = await ctx.db.prepare(
      'INSERT INTO ansible_schedules (id, workspace, target_kind, target_id, owner, cron, timezone, answers, enabled, created_at, next_at)' +
      ' SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ' + manage.sql + (apply ? ' AND ' + apply.sql : ''),
    ).bind(scheduleId, workspace, kind, id, ctx.actor, f.cron, f.timezone, JSON.stringify(f.answers), Number(f.enabled),
      ctx.now, next, ...manage.values, ...(apply?.values ?? [])).run();
    if (!inserted.meta.changes) throw new HttpError(403, 'Workspace capability required');
    return json({ data: view(await get(ctx, scheduleId)) }, 201);
  }
  if (path.length === 1 && request.method === 'GET') {
    const url = new URL(request.url), workspace = identifier(url.searchParams.get('workspace-id'), 'workspace-id'), page = pagination(url);
    await ctx.require(workspace, 'run:read');
    const rows = await ctx.db.prepare('SELECT * FROM ansible_schedules WHERE workspace = ? AND archived=0 ORDER BY id LIMIT ? OFFSET ?').bind(workspace, page.limit, page.offset).all<Schedule>();
    const count = await ctx.db.prepare('SELECT COUNT(*) AS total FROM ansible_schedules WHERE workspace = ? AND archived=0').bind(workspace).first<{total: number}>();
    return collection({ rows: rows.results, total: count?.total ?? 0 }, page, view);
  }
  if (path.length !== 2) throw new HttpError(405, 'Method not allowed');
  const s = await get(ctx, identifier(path[1], 'schedule id'));
  if (request.method === 'GET') { await ctx.require(s.workspace, 'run:read'); return json({ data: view(s) }); }
  await ctx.require(s.workspace, 'ansible:manage');
  if (request.method === 'PATCH') {
    const data = await attributes(request);
    allowed(data, ['cron', 'timezone', 'answers', 'enabled', 'version']);
    if (data.version !== undefined && (!Number.isSafeInteger(data.version) || (data.version as number) < 1)) throw new HttpError(422, 'Invalid version');
    if (data.version !== undefined && data.version !== s.version) throw new HttpError(409, 'Schedule changed');
    if (!['cron', 'timezone', 'answers', 'enabled'].some(key => Object.hasOwn(data, key))) throw new HttpError(422, 'No schedule changes supplied');
    const edits = ['cron', 'timezone', 'answers'].some(key => Object.hasOwn(data, key));
    const enabling = data.enabled === true;
    if ((edits || enabling || data.enabled !== false) && ctx.actor !== s.owner) throw new HttpError(403, 'Only the schedule owner may edit or enable it');
    const f = fields(data, s);
    const disablingOnly = data.enabled === false && !edits;
    let next = s.next_at;
    if (!disablingOnly) {
      const target = await ctx.getDefinition(s.target_kind, s.target_id);
      if (target.workspace !== s.workspace) throw new HttpError(404, 'Target not found');
      await ctx.prepareTarget(target, f.answers);
      if (f.enabled) await ctx.require(s.workspace, 'run:apply');
      next = nextOccurrence(f.cron, f.timezone, ctx.now);
      if (next === null) throw new HttpError(422, 'Cron has no occurrence in the supported horizon');
    }
    const requireApply = f.enabled && !disablingOnly;
    const manage = ctx.grantCheck(s.workspace, 'ansible:manage');
    const apply = requireApply ? ctx.asActor(s.owner).grantCheck(s.workspace, 'run:apply') : null;
    const result = await ctx.db.prepare(
      'UPDATE ansible_schedules SET cron=?, timezone=?, answers=?, enabled=?, next_at=?, version=version+1' +
      ' WHERE id=? AND version=? AND archived=0 AND ' + manage.sql + (apply ? ' AND ' + apply.sql : ''),
    ).bind(f.cron, f.timezone, JSON.stringify(f.answers), Number(f.enabled), next, s.id, s.version,
      ...manage.values, ...(apply?.values ?? [])).run();
    if (!result.meta.changes) { await ctx.require(s.workspace, 'ansible:manage'); if (requireApply) await ctx.asActor(s.owner).require(s.workspace, 'run:apply'); throw new HttpError(409, 'Schedule changed'); }
    return json({ data: view(await get(ctx, s.id)) });
  }
  if (request.method === 'DELETE') {
    const manage = ctx.grantCheck(s.workspace, 'ansible:manage');
    const result = await ctx.db.prepare(
      'UPDATE ansible_schedules SET archived=1, enabled=0, version=version+1 WHERE id=? AND version=? AND archived=0 AND ' + manage.sql,
    ).bind(s.id, s.version, ...manage.values).run();
    if (!result.meta.changes) { await ctx.require(s.workspace, 'ansible:manage'); throw new HttpError(409, 'Schedule changed'); }
    return new Response(null, { status: 204 });
  }
  throw new HttpError(405, 'Method not allowed');
}

export async function reconcileSchedules(ctx: Context, tick: number): Promise<void> {
  const due = await ctx.db.prepare('SELECT * FROM ansible_schedules WHERE enabled=1 AND archived=0 AND next_at <= ? ORDER BY next_at LIMIT 100').bind(tick).all<Schedule>();
  for (const s of due.results) {
    try {
      const owner = ctx.asActor(s.owner);
      await owner.require(s.workspace, 'run:apply');
      const target = await owner.getDefinition(s.target_kind, s.target_id);
      if (target.workspace !== s.workspace) continue;
      const plan = await owner.prepareTarget(target, JSON.parse(s.answers));
      const next = nextOccurrence(s.cron, s.timezone, tick);
      if (s.next_at === null || next === null) continue;
      const occurrence = s.next_at;
      await owner.scheduledLaunch(plan, {
        id: s.id, occurrence,
        guard: { sql: 'EXISTS (SELECT 1 FROM ansible_schedules WHERE id=? AND enabled=1 AND archived=0 AND version=? AND next_at=?) AND NOT EXISTS (SELECT 1 FROM ansible_schedule_occurrences WHERE schedule_id=? AND occurrence=?)', values: [s.id, s.version, occurrence, s.id, occurrence] },
        statements: launch => [
          ctx.db.prepare('INSERT INTO ansible_schedule_occurrences (schedule_id, occurrence, launch_id) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM ansible_launches WHERE id=?)').bind(s.id, occurrence, launch.id, launch.id),
          ctx.db.prepare('UPDATE ansible_schedules SET last_at=?, next_at=?, blocked=NULL, version=version+1 WHERE id=? AND version=? AND EXISTS (SELECT 1 FROM ansible_launches WHERE id=?)').bind(tick, next, s.id, s.version, launch.id),
        ],
      });
    } catch (error) {
      if (error instanceof HttpError && error.status >= 400 && error.status < 500) {
        try { await ctx.db.prepare('UPDATE ansible_schedules SET blocked=? WHERE id=? AND version=?').bind(error.message.slice(0, 256), s.id, s.version).run(); }
        catch { console.error('Failed to record schedule block', s.id); }
      } else console.error('Scheduled launch skipped', s.id);
    }
  }
}

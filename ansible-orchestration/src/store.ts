import {
  HttpError, identifier, type Capability, type Context, type Definition, type JobSelectors, type Kind,
  type Launch, type LaunchPlan, type Page, type PinnedJob, type Rows, type ScheduleAdmission,
} from "./contracts";
import { workspaceCapabilities, workspaceGrantCheck, type TerraPodIdentity } from "./identity";

type DefinitionRow = Omit<Definition, "attributes"> & { attributes: string };
interface StateRow { state: string; fingerprint: string | null }

export interface ControllerAdapters {
  resolve(actor: string, selectors: JobSelectors): Promise<Omit<PinnedJob, "answers">>;
  prepare(ctx: Context, definition: Definition, answers: unknown): Promise<LaunchPlan>;
  advance(launch: Launch, now: number): void;
}

export const activeStatuses = "'queued', 'running', 'awaiting-approval', 'cancelling', 'reconciling'";

function decodeDefinition(row: DefinitionRow): Definition {
  return { ...row, attributes: JSON.parse(row.attributes) as Definition["attributes"] };
}

function decodeLaunch(row: StateRow): Launch {
  return JSON.parse(row.state) as Launch;
}

function canonical(value: unknown): string {
  const ordered = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(ordered);
    if (input && typeof input === "object") return Object.fromEntries(
      Object.entries(input).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, child]) => [key, ordered(child)]),
    );
    return input;
  };
  return JSON.stringify(ordered(value));
}

export async function fingerprint(value: unknown): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(value)));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

type CommitEffects = (launch: Launch, mutation: string) => D1PreparedStatement[];

export class Controller implements Context {
  constructor(
    readonly db: D1Database,
    readonly actor: string,
    private clock: number | (() => number),
    private adapters: ControllerAdapters,
    private identity?: TerraPodIdentity,
  ) {}

  get now() { return typeof this.clock === "number" ? this.clock : this.clock(); }

  asActor(actor: string) {
    const identity = actor === this.actor || !this.identity ? this.identity : {};
    return new Controller(this.db, actor, this.clock, this.adapters, identity);
  }

  capabilities(workspace: string) {
    return workspaceCapabilities(this.db, this.actor, workspace, this.identity);
  }

  async require(workspace: string, capability: Capability) {
    if (!(await this.capabilities(workspace)).includes(capability)) {
      throw new HttpError(403, "Workspace capability required");
    }
  }

  grantCheck(workspace: string, capability: Capability) {
    return workspaceGrantCheck(this.actor, workspace, capability, this.identity);
  }

  resolveJob(selectors: JobSelectors) { return this.adapters.resolve(this.actor, selectors); }

  async getDefinition(kind: Kind, id: string, includeArchived = false): Promise<Definition> {
    const row = await this.db.prepare(
      "SELECT id, workspace, kind, revision, attributes, archived_at AS archivedAt FROM ansible_definitions WHERE kind = ? AND id = ?" + (includeArchived ? "" : " AND archived_at IS NULL"),
    ).bind(kind, id).first<DefinitionRow>();
    if (!row) throw new HttpError(404, "Template not found");
    return decodeDefinition(row);
  }

  async getDefinitions(kind: Kind, workspace: string, ids: string[]) {
    const rows = await this.db.prepare(
      "SELECT id, workspace, kind, revision, attributes FROM ansible_definitions" +
      " WHERE kind = ? AND workspace = ? AND archived_at IS NULL AND id IN (SELECT value FROM json_each(?))",
    ).bind(kind, workspace, JSON.stringify(ids)).all<DefinitionRow>();
    return rows.results.map(decodeDefinition);
  }

  async listDefinitions(kind: Kind, workspace: string, page: Page): Promise<Rows<Definition>> {
    const filter = " FROM ansible_definitions WHERE kind = ? AND workspace = ? AND archived_at IS NULL";
    const [records, count] = await this.db.batch<DefinitionRow & { total: number }>([
      this.db.prepare("SELECT id, workspace, kind, revision, attributes" + filter + " ORDER BY id LIMIT ? OFFSET ?")
        .bind(kind, workspace, page.limit, page.offset),
      this.db.prepare("SELECT COUNT(*) AS total" + filter).bind(kind, workspace),
    ]);
    return { rows: records.results.map(decodeDefinition), total: count.results[0].total };
  }

  async createDefinition(kind: Kind, workspace: string, attributes: Record<string, unknown>) {
    const definition = { id: crypto.randomUUID(), workspace, kind, revision: 1, attributes };
    const grant = this.grantCheck(workspace, "ansible:manage");
    const row = await this.db.prepare(
      "INSERT INTO ansible_definitions (id, workspace, kind, revision, attributes) SELECT ?, ?, ?, 1, ? WHERE " + grant.sql,
    ).bind(definition.id, workspace, kind, JSON.stringify(attributes), ...grant.values).run();
    if (!row.meta.changes) throw new HttpError(403, "Workspace capability required");
    return definition;
  }

  async updateDefinition(definition: Definition, attributes: Record<string, unknown>) {
    const grant = this.grantCheck(definition.workspace, "ansible:manage");
    const result = await this.db.prepare(
      "UPDATE ansible_definitions SET attributes = ?, revision = revision + 1 WHERE id = ? AND revision = ? AND archived_at IS NULL AND " + grant.sql,
    ).bind(JSON.stringify(attributes), definition.id, definition.revision, ...grant.values).run();
    if (!result.meta.changes) {
      await this.require(definition.workspace, "ansible:manage");
      throw new HttpError(409, "Template revision changed");
    }
    return { ...definition, attributes, revision: definition.revision + 1 };
  }

  async archiveDefinition(definition: Definition) {
    const grant = this.grantCheck(definition.workspace, "ansible:manage");
    const result = await this.db.prepare(
      "UPDATE ansible_definitions SET archived_at = ?, revision = revision + 1 WHERE id = ? AND revision = ? AND archived_at IS NULL AND " + grant.sql,
    ).bind(this.now, definition.id, definition.revision, ...grant.values).run();
    if (!result.meta.changes) {
      await this.require(definition.workspace, "ansible:manage");
      throw new HttpError(409, "Template revision changed");
    }
  }

  prepareTarget(definition: Definition, answers: unknown) { return this.adapters.prepare(this, definition, answers); }

  async getLaunch(id: string): Promise<Launch> {
    const row = await this.db.prepare("SELECT state FROM ansible_launches WHERE id = ?").bind(id).first<StateRow>();
    if (!row) throw new HttpError(404, "Launch not found");
    return decodeLaunch(row);
  }

  async listLaunches(workspace: string, page: Page): Promise<Rows<Launch>> {
    const [records, count] = await this.db.batch<StateRow & { total: number }>([
      this.db.prepare("SELECT state FROM ansible_launches WHERE workspace = ? ORDER BY created_at DESC, id LIMIT ? OFFSET ?")
        .bind(workspace, page.limit, page.offset),
      this.db.prepare("SELECT COUNT(*) AS total FROM ansible_launches WHERE workspace = ?").bind(workspace),
    ]);
    return { rows: records.results.map(decodeLaunch), total: count.results[0].total };
  }

  private async replay(workspace: string, key: string, expected: string) {
    const row = await this.db.prepare(
      "SELECT state, fingerprint FROM ansible_launches WHERE workspace = ? AND actor = ? AND replay_key = ?",
    ).bind(workspace, this.actor, key).first<StateRow>();
    if (!row) return null;
    if (row.fingerprint !== expected) throw new HttpError(409, "Idempotency key was used for a different launch");
    return { launch: decodeLaunch(row), replayed: true };
  }

  async manualLaunch(request: Request, definition: Definition, answers: unknown) {
    const { workspace } = definition;
    await this.require(workspace, "run:apply");
    const key = identifier(request.headers.get("idempotency-key"), "Idempotency-Key");
    const hash = await fingerprint([definition.kind, definition.id, answers]);
    const prior = await this.replay(workspace, key, hash);
    if (prior) return prior;
    if (definition.archivedAt !== null && definition.archivedAt !== undefined) throw new HttpError(404, "Template not found");
    const plan = await this.prepareTarget(definition, answers);
    const launch = await this.insertLaunch(plan, key, hash);
    if (launch) return { launch, replayed: false };
    await this.require(workspace, "run:apply");
    const retry = await this.replay(workspace, key, hash);
    if (retry) return retry;
    throw new HttpError(409, "A template changed during launch. Reload and try again.");
  }

  async scheduledLaunch(plan: LaunchPlan, schedule: ScheduleAdmission) {
    return Boolean(await this.insertLaunch(plan, null, null, schedule));
  }

  private async insertLaunch(plan: LaunchPlan, key: string | null, hash: string | null, schedule?: ScheduleAdmission) {
    const { target } = plan;
    const launch: Launch = {
      id: crypto.randomUUID(), workspace: target.workspace, actor: this.actor, revision: 1, createdAt: this.now,
      target: { id: target.id, kind: target.kind, revision: target.revision }, status: "queued",
      answers: plan.answers, nodes: plan.nodes, edges: plan.edges,
      ...(schedule ? { schedule: { id: schedule.id, occurrence: schedule.occurrence } } : {}),
    };
    this.adapters.advance(launch, this.now);
    const definitionChecks = plan.definitions.map(({ id, revision }) => ({ id, revision }));
    const grant = this.grantCheck(launch.workspace, "run:apply");
    const credentialPins = launch.nodes.flatMap(node => (node.job?.credentials ?? []).filter(pin => pin.digest));
    const insert = this.db.prepare(
      "INSERT INTO ansible_launches (id, workspace, actor, target, created_at, status, revision, state, mutation, replay_key, fingerprint)" +
      " SELECT ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ? WHERE " + grant.sql +
      " AND NOT EXISTS (SELECT 1 FROM json_each(?) AS required WHERE NOT EXISTS (" +
      "SELECT 1 FROM ansible_definitions WHERE id = json_extract(required.value, '$.id') AND revision = json_extract(required.value, '$.revision')" +
      " AND workspace = ? AND archived_at IS NULL))" +
      (credentialPins.length ? " AND NOT EXISTS (SELECT 1 FROM json_each(?) p WHERE NOT EXISTS (SELECT 1 FROM secret_versions s JOIN workspaces w ON w.id=s.workspace_id AND w.deleted_at IS NULL WHERE s.id=json_extract(p.value, '$.version') AND s.workspace_id=? AND s.delivery='configure-credentials' AND s.ciphertext_sha256=json_extract(p.value, '$.digest')))" : "") +
      (schedule ? " AND NOT EXISTS (SELECT 1 FROM ansible_launches WHERE target = ? AND status IN (" + activeStatuses + "))" +
        " AND (" + schedule.guard.sql + ")" : "") +
      " ON CONFLICT (workspace, actor, replay_key) DO NOTHING",
    ).bind(
      launch.id, launch.workspace, this.actor, target.id, this.now, launch.status, encode(launch), launch.id, key, hash,
      ...grant.values, JSON.stringify(definitionChecks), launch.workspace,
      ...(credentialPins.length ? [JSON.stringify(credentialPins), launch.workspace] : []),
      ...(schedule ? [target.id, ...schedule.guard.values] : []),
    );
    const [result] = await this.db.batch([
      insert, this.audit(launch.id, launch.id, schedule ? "launch.scheduled" : "launch.created"), ...(schedule?.statements(launch) ?? []),
    ]);
    return result.meta.changes ? launch : null;
  }

  async mutateLaunch(id: string, action: string, mutate: (launch: Launch) => boolean, capability?: Capability, effects?: CommitEffects) {
    for (let retry = 0; retry < 6; retry++) {
      const launch = await this.getLaunch(id);
      if (capability) await this.require(launch.workspace, capability);
      const currentRevision = launch.revision;
      if (!mutate(launch)) return launch;
      this.adapters.advance(launch, this.now);
      launch.revision++;
      const mutation = crypto.randomUUID();
      const grant = capability ? this.grantCheck(launch.workspace, capability) : null;
      const [result] = await this.db.batch([
        this.db.prepare(
          "UPDATE ansible_launches SET state = ?, status = ?, revision = ?, mutation = ? WHERE id = ? AND revision = ?" +
          (grant ? " AND " + grant.sql : ""),
        ).bind(encode(launch), launch.status, launch.revision, mutation, id, currentRevision,
          ...(grant?.values ?? [])),
        this.audit(id, mutation, action), ...(effects?.(launch, mutation) ?? []),
      ]);
      if (result.meta.changes) return launch;
    }
    throw new HttpError(409, "Launch changed concurrently. Retry the action.");
  }

  private audit(id: string, mutation: string, action: string) {
    return this.db.prepare(
      "INSERT INTO ansible_audit (id, launch_id, actor, action, created_at)" +
      " SELECT ?, id, ?, ?, ? FROM ansible_launches WHERE id = ? AND mutation = ?",
    ).bind(mutation, this.actor, action, this.now, id, mutation);
  }
}

function encode(launch: Launch) {
  const value = JSON.stringify(launch);
  if (new TextEncoder().encode(value).byteLength > 512 * 1024) throw new HttpError(413, "Launch state exceeds 512 KiB");
  return value;
}

export function advanceJob(launch: Launch) {
  const node = launch.nodes[0];
  if (node.status === "pending") node.status = "queued";
  const status = node.status;
  if (status === "queued" || status === "running" || status === "succeeded" || status === "failed" ||
      status === "cancelling" || status === "cancelled" || status === "reconciling") launch.status = status;
}

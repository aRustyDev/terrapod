export type Capability = "run:read" | "run:apply" | "run:cancel" | "ansible:manage" | "ansible:approve";
export type Kind = "job-templates" | "workflow-templates";
export interface Definition {
  id: string;
  workspace: string;
  kind: Kind;
  revision: number;
  archivedAt?: number | null;
  attributes: Record<string, unknown>;
}
export type SurveyValue = string | number | boolean;
export interface JobSelectors {
  workspace: string;
  project: string;
  revision: string;
  playbook: string;
  inventory: string;
  image: string;
  pool: string;
  credentials: string[];
}
export interface PinnedJob {
  project: string;
  commit: string;
  source: string;
  playbook: string;
  inventory: { id: string; version: string; digest: string };
  image: string;
  pool: string;
  credentials: { id: string; version: string; digest?: string }[];
  answers: Record<string, SurveyValue>;
}
export type NodeStatus = "pending" | "queued" | "awaiting-approval" | "running" | "succeeded" | "failed" | "denied" | "timed-out" | "skipped" | "cancelling" | "cancelled" | "reconciling";
export type LaunchStatus = "queued" | "running" | "awaiting-approval" | "succeeded" | "failed" | "cancelling" | "cancelled" | "reconciling";
export interface Attempt {
  id: string;
  runner: string;
  claim: string;
  expiresAt: number;
  sequence: number;
  eventHash?: string;
}
export interface HostResult {
  status: "ok" | "changed" | "failed" | "unreachable" | "skipped" | "unreached";
  host: string;
}
export interface JobResult {
  targets: string[];
  hosts: HostResult[];
  artifact?: { key: string; digest: string };
}
export interface Node {
  id: string;
  kind: "job" | "approval";
  name: string;
  status: NodeStatus;
  job?: PinnedJob;
  template?: { id: string; revision: number };
  timeoutMs?: number;
  deadline?: number;
  join?: "any" | "all";
  decision?: { actor: string; at: number; action: "approve" | "deny" };
  attempt?: Attempt;
  result?: JobResult;
  nativeArtifacts?: Partial<Record<string, { digest: string; size: number }>>;
}
export interface Edge {
  from: string;
  to: string;
  on: "success" | "failure" | "always";
}
export interface LaunchPlan {
  target: Definition;
  definitions: Definition[];
  nodes: Node[];
  edges: Edge[];
  answers: Record<string, SurveyValue>;
}
export interface Launch {
  id: string;
  workspace: string;
  actor: string;
  target: { id: string; kind: Kind; revision: number };
  createdAt: number;
  revision: number;
  status: LaunchStatus;
  nodes: Node[];
  edges: Edge[];
  answers: Record<string, SurveyValue>;
  schedule?: { id: string; occurrence: number };
}
export interface Page { limit: number; offset: number }
export interface Rows<T> { rows: T[]; total: number }
export interface ScheduleAdmission {
  id: string;
  occurrence: number;
  // SQL fragments and statements are internal and supplied by the schedules module.
  guard: { sql: string; values: (string | number | null)[] };
  statements: (launch: Launch) => D1PreparedStatement[];
}
export interface Context {
  db: D1Database;
  actor: string;
  now: number;
  asActor(actor: string): Context;
  require(workspace: string, capability: Capability): Promise<void>;
  grantCheck(workspace: string, capability: Capability): { sql: string; values: string[] };
  resolveJob(selectors: JobSelectors): Promise<Omit<PinnedJob, "answers">>;
  getDefinition(kind: Kind, id: string, includeArchived?: boolean): Promise<Definition>;
  getDefinitions(kind: Kind, workspace: string, ids: string[]): Promise<Definition[]>;
  listDefinitions(kind: Kind, workspace: string, page: Page): Promise<Rows<Definition>>;
  createDefinition(kind: Kind, workspace: string, attributes: Record<string, unknown>): Promise<Definition>;
  updateDefinition(definition: Definition, attributes: Record<string, unknown>): Promise<Definition>;
  archiveDefinition(definition: Definition): Promise<void>;
  prepareTarget(definition: Definition, answers: unknown): Promise<LaunchPlan>;
  manualLaunch(request: Request, definition: Definition, answers: unknown): Promise<{ launch: Launch; replayed: boolean }>;
  scheduledLaunch(plan: LaunchPlan, schedule: ScheduleAdmission): Promise<boolean>;
  getLaunch(id: string): Promise<Launch>;
  listLaunches(workspace: string, page: Page): Promise<Rows<Launch>>;
  mutateLaunch(id: string, action: string, mutate: (launch: Launch) => boolean, capability?: Capability): Promise<Launch>;
}
export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(422, "Expected an object");
  return value as Record<string, unknown>;
}

export async function attributes(request: Request): Promise<Record<string, unknown>> {
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, "JSON body required");
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let bytes = 0;
  let content = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 64 * 1024) throw new HttpError(413, "JSON body exceeds 64 KiB");
      content += decoder.decode(value, { stream: true });
    }
    const document = object(JSON.parse(content + decoder.decode()));
    return object(object(document.data).attributes);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "Invalid JSON document");
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function json(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { "content-type": "application/vnd.api+json", "cache-control": "no-store" } });
}

export function resource(type: string, id: string, fields: Record<string, unknown>) {
  return { type, id, attributes: fields };
}

export function pagination(url: URL): Page {
  const number = Number(url.searchParams.get("page[number]") ?? 1);
  const limit = Number(url.searchParams.get("page[size]") ?? 25);
  if (!Number.isSafeInteger(number) || number < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isSafeInteger((number - 1) * limit)) throw new HttpError(422, "Invalid pagination");
  return { limit, offset: (number - 1) * limit };
}
export function collection<T>(rows: Rows<T>, page: Page, format: (item: T) => unknown): Response {
  return json({ data: rows.rows.map(format), meta: { pagination: {
    "current-page": page.offset / page.limit + 1, "page-size": page.limit,
    "total-count": rows.total, "total-pages": Math.ceil(rows.total / page.limit),
  } } });
}

export function definitionResource(item: Definition) {
  return resource(item.kind, item.id, { ...item.attributes, "workspace-id": item.workspace, revision: item.revision });
}

export function launchResource(item: Launch, permissions: Record<string, boolean> = {}) {
  const nodes = item.nodes.map(({ attempt, job, result, ...node }) => ({
    ...node,
    ...(job ? { job: {
      project: job.project, commit: job.commit, playbook: job.playbook, inventory: job.inventory,
      image: job.image, pool: job.pool, "survey-questions": Object.keys(job.answers),
    } } : {}),
    ...(result ? { result: { targets: result.targets, hosts: result.hosts, "has-artifact": Boolean(result.artifact || node.nativeArtifacts) } } : {}),
  }));
  return resource("launches", item.id, {
    "workspace-id": item.workspace, actor: item.actor, target: item.target, "created-at": new Date(item.createdAt).toISOString(),
    revision: item.revision, status: item.status, nodes, edges: item.edges, schedule: item.schedule, permissions,
  });
}

export function identifier(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value)) {
    throw new HttpError(422, "Invalid " + field);
  }
  return value;
}

import { configureLogURL, serveConfigureEvents, serveConfigureLog } from "./configure-reads";
import { runByID } from "./runs";
import { configurationArchiveDigest } from "./configure-archive";
import { configureOperatorSpec } from "./configure-inventory-snapshot";
import { cancelConfigure, readConfigureArtifact, validateConfigureSpec } from "./configure";
import { body, HttpError, integer, json, record, string } from "./http";
import type { ControlEnv } from "./control";

interface Operator {
  id: string;
  tokenHash?: string;
  authorize(workspaceID: string, capability: string): void;
  admin(): void;
}

interface ConfigureRun {
  id: string;
  workspace_id: string;
  status: string;
  pool: string;
  spec: string;
  created_at: number;
  archive_key: string;
  archive_configuration_id: string | null;
  archive_transfer_id: string | null;
  archive_plain_size: number | null;
  deadline_seconds: number;
  source_run: string | null;
  parent_run_id: string | null;
}

interface Target { name: string; identity: string }
interface Host {
  name: string;
  ok: number;
  changed: number;
  failures: number;
  unreachable: number;
  skipped: number;
  rescued: number;
  ignored: number;
  sawUnreachable: boolean;
}

function document(run: Pick<ConfigureRun, "id" | "workspace_id" | "status" | "pool" | "created_at" | "source_run" | "parent_run_id">,
  type: "configure-runs" | "runs" = "configure-runs") {
  return { data: {
    id: run.id, type,
    attributes: { status: run.status, "is-configure": !run.parent_run_id, "run-kind": run.parent_run_id ? "full" : "configure", pool: run.pool,
      "created-at": new Date(run.created_at * 1000).toISOString() },
    relationships: { workspace: { data: { type: "workspaces", id: run.workspace_id } },
      ...(run.parent_run_id ? { "parent-run": { data: { type: "runs", id: run.parent_run_id } } } : {}),
      ...(run.source_run ? { "source-run": { data: { type: "configure-runs", id: run.source_run } } } : {}) },
  } };
}

const applyGrant = " AND (? NOT LIKE 'usr-%' OR EXISTS (SELECT 1 FROM identity_grants g" +
  " JOIN identity_tokens t ON t.principal_id=g.principal_id WHERE g.principal_id=? AND g.workspace_id=w.id" +
  " AND g.capability='run:apply' AND t.token_hash=? AND t.revoked_at IS NULL AND t.expires_at>unixepoch()))";
const available = " w.deleted_at IS NULL AND w.lock_owner IS NULL AND w.state_diverged=0";
const idSuffix = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const workspaceIDPattern = new RegExp("^ws-" + idSuffix + "$");
const configureIDPattern = new RegExp("^(?:cfg|run)-" + idSuffix + "$");

function poolSettings(env: ControlEnv, input: Record<string, unknown>, digest: string) {
  if (!env.CONFIGURE_POOL_ID || !env.CONFIGURE_POOL_TOKEN) throw new HttpError(503, "Configure pool unavailable");
  if (input.pool !== undefined && input.pool !== env.CONFIGURE_POOL_ID) throw new HttpError(422, "Configure pool unavailable");
  const spec = configureOperatorSpec({ ...record(input.spec), archiveSha256: digest });
  validateConfigureSpec(spec);
  const deadline = integer(input["deadline-seconds"] ?? 1200, 1, 86400, "configure deadline");
  return { pool: env.CONFIGURE_POOL_ID, spec: JSON.stringify(spec), deadline };
}

async function optIn(request: Request, env: ControlEnv, workspaceID: string, who: Operator): Promise<Response> {
  who.admin();
  if (request.method === "DELETE") {
    const changed = await env.DB.prepare("DELETE FROM workspace_configure_handoffs WHERE workspace_id=? AND EXISTS" +
      " (SELECT 1 FROM workspaces w WHERE w.id=workspace_id AND" + available + ")" +
      " AND NOT EXISTS (SELECT 1 FROM managed_runs r WHERE r.workspace_id=workspace_configure_handoffs.workspace_id" +
      " AND r.configure_after_apply=1 AND r.status IN ('queued','planning','planned','apply_queued','applying')) RETURNING workspace_id")
      .bind(workspaceID).first();
    if (!changed) throw new HttpError(409, "Workspace cannot change configure settings");
    return new Response(null, { status: 204 });
  }
  if (request.method !== "PUT") throw new HttpError(404, "Not found");
  const settings = poolSettings(env, await body(request), "0".repeat(64));
  const changed = await env.DB.prepare(
    "INSERT INTO workspace_configure_handoffs (workspace_id,pool,spec,deadline_seconds)" +
    " SELECT w.id,?,?,? FROM workspaces w WHERE w.id=? AND" + available +
    " ON CONFLICT(workspace_id) DO UPDATE SET pool=excluded.pool,spec=excluded.spec,deadline_seconds=excluded.deadline_seconds RETURNING workspace_id",
  ).bind(settings.pool, settings.spec, settings.deadline, workspaceID).first();
  if (!changed) throw new HttpError(409, "Workspace cannot change configure settings");
  return new Response(null, { status: 204 });
}

interface ConfigureWorkspaceSettings { pool: string; spec: string; deadline_seconds: number }

async function admit(request: Request, env: ControlEnv, workspaceID: string, who: Operator): Promise<Response> {
  who.authorize(workspaceID, "run:apply");
  const input = await body(request);
  const configuration = string(input["configuration-version"], new RegExp("^cv-" + idSuffix + "$"), "configuration version");
  return admitConfigureRun(env, workspaceID, who, configuration, input);
}

async function admitConfigureRun(env: ControlEnv, workspaceID: string, who: Operator,
  configuration: string | null, input: Record<string, unknown>, workspaceSettings?: ConfigureWorkspaceSettings): Promise<Response> {
  const cv = await env.DB.prepare(
    "SELECT id,object_key,encryption_transfer_id FROM configuration_versions" +
    " WHERE (? IS NULL OR id=?) AND workspace_id=? AND status='uploaded' AND speculative=0 AND object_key IS NOT NULL AND size>0" +
    " ORDER BY uploaded_at DESC,created_at DESC,id DESC LIMIT 1",
  ).bind(configuration, configuration, workspaceID).first<{ id: string; object_key: string; encryption_transfer_id: string | null }>();
  if (!cv) throw new HttpError(422, "An uploaded, non-speculative configuration version is required");
  const settings = poolSettings(env, input, await configurationArchiveDigest(env, cv.object_key, cv.encryption_transfer_id));
  const recipeGuard = workspaceSettings ?
    " AND EXISTS (SELECT 1 FROM workspace_configure_handoffs h WHERE h.workspace_id=w.id AND h.pool=? AND h.spec=? AND h.deadline_seconds=?)" : "";
  const run = await env.DB.prepare(
    "INSERT INTO configure_runs (id,workspace_id,actor,pool,archive_key,spec,deadline_seconds,status,created_at," +
    " archive_configuration_id,archive_transfer_id,archive_plain_size)" +
    " SELECT ?,w.id,?,?,cv.object_key,?,?,'queued',unixepoch(),cv.id,cv.encryption_transfer_id,cv.size" +
    " FROM workspaces w JOIN configuration_versions cv ON cv.workspace_id=w.id AND cv.id=?" +
    " WHERE w.id=? AND" + available + " AND cv.status='uploaded' AND cv.speculative=0 AND cv.object_key=?" +
    applyGrant + recipeGuard + " RETURNING *",
  ).bind("cfg-" + crypto.randomUUID(), who.id, settings.pool, settings.spec, settings.deadline, cv.id,
    workspaceID, cv.object_key, who.id, who.id, who.tokenHash ?? null,
    ...(workspaceSettings ? [workspaceSettings.pool, workspaceSettings.spec, workspaceSettings.deadline_seconds] : [])).first<ConfigureRun>();
  if (!run) throw new HttpError(409, "Workspace cannot admit a configure run");
  return json(document(run, workspaceSettings ? "runs" : "configure-runs"), 201);
}

export async function admitNativeConfigure(request: Request, env: ControlEnv, who: Operator): Promise<Response | null> {
  const clone = new Request(request.url, { method: "POST", headers: request.headers, body: request.clone().body });
  const data = record((await body(clone)).data);
  const attrs = record(data.attributes ?? {});
  if (attrs["is-configure"] === undefined || attrs["is-configure"] === false) return null;
  if (attrs["is-configure"] !== true) throw new HttpError(422, "Invalid is-configure option");
  if (env.CONFIGURE_ENABLED !== "true") throw new HttpError(422, "Configure runs are disabled");
  if (data.type !== undefined && data.type !== "runs") throw new HttpError(422, "Invalid run type");

  const relationships = record(data.relationships);
  const workspace = record(record(relationships.workspace).data);
  if (workspace.type !== "workspaces") throw new HttpError(422, "Invalid workspace relationship");
  const workspaceID = string(workspace.id, workspaceIDPattern, "workspace ID");
  who.authorize(workspaceID, "run:apply");

  const planOptions = ["plan-only", "is-destroy", "refresh-only", "save-plan", "allow-empty-apply", "configure-after-apply", "auto-apply"];
  if (planOptions.some(key => attrs[key] !== undefined && attrs[key] !== false) || attrs.refresh !== undefined ||
      ["target-addrs", "replace-addrs", "variables"].some(key => attrs[key] !== undefined &&
        (!Array.isArray(attrs[key]) || attrs[key].length !== 0))) {
    throw new HttpError(422, "Plan and apply options are unavailable for configure runs");
  }
  const settings = await env.DB.prepare(
    "SELECT h.pool,h.spec,h.deadline_seconds FROM workspace_configure_handoffs h JOIN workspaces w ON w.id=h.workspace_id" +
    " WHERE h.workspace_id=? AND w.deleted_at IS NULL",
  ).bind(workspaceID).first<ConfigureWorkspaceSettings>();
  if (!settings) throw new HttpError(422, "Workspace configure settings are required");

  const spec = record(JSON.parse(settings.spec));
  const playbook = attrs.playbook === undefined || attrs.playbook === "" ? spec.playbook :
    string(attrs.playbook, /^[^\x00-\x1f\x7f]{1,1024}$/, "playbook");
  if (typeof playbook !== "string" || !playbook || playbook.startsWith("/") || playbook.split("/").includes("..") ||
      (Array.isArray(spec.playbooks) && spec.playbooks.length > 0 && !spec.playbooks.includes(playbook))) {
    throw new HttpError(422, "Playbook is unavailable for this workspace");
  }
  spec.playbook = playbook;
  if (attrs.limit !== undefined && attrs.limit !== "") {
    spec.limit = string(attrs.limit, /^[^\x00-\x1f\x7f]{1,1024}$/, "host limit");
  }

  const configuration = relationships["configuration-version"] === undefined ? null : record(relationships["configuration-version"]).data;
  let versionID: string | null = null;
  if (configuration !== null) {
    const version = record(configuration);
    if (version.type !== "configuration-versions") throw new HttpError(422, "Invalid configuration version relationship");
    versionID = string(version.id, new RegExp("^cv-" + idSuffix + "$"), "configuration version");
  }
  return admitConfigureRun(env, workspaceID, who, versionID,
    { pool: settings.pool, spec, "deadline-seconds": settings.deadline_seconds }, settings);
}

async function lookup(env: ControlEnv, id: string): Promise<ConfigureRun | null> {
  return env.DB.prepare(
    "SELECT r.* FROM configure_runs r JOIN workspaces w ON w.id=r.workspace_id" +
    " WHERE w.deleted_at IS NULL AND r." + (id.startsWith("cfg-") ? "id" : "parent_run_id") + "=?",
  ).bind(id).first<ConfigureRun>();
}

async function hostResults(env: ControlEnv, run: ConfigureRun) {
  const receipt = await env.DB.prepare(
    "SELECT targets,result FROM configure_attempts WHERE run_id=? AND status IN ('completed','stopped') ORDER BY created_at DESC LIMIT 1",
  ).bind(run.id).first<{ targets: string | null; result: string | null }>();
  const targets: Target[] = JSON.parse(receipt?.targets ?? "[]");
  const result: {hosts?: Host[]} = JSON.parse(receipt?.result ?? "{}");
  const reports = new Map((result.hosts ?? []).map(host => [host.name, host]));
  const outstanding: Target[] = [];
  const data = targets.map((target, index) => {
    const host = reports.get(target.name);
    if (!host || host.failures > 0 || host.sawUnreachable) outstanding.push(target);
    return { id: run.id + "-" + index, type: "run-host-results", attributes: {
      host: target.name, reached: Boolean(host), status: !host ? "not-reached" :
        host.sawUnreachable ? "unreachable" : host.failures > 0 ? "failed" :
        host.ignored > 0 ? "ignored-failure" : host.changed > 0 ? "changed" : "ok",
      ok: host?.ok ?? null, changed: host?.changed ?? null, failures: host?.failures ?? null,
      unreachable: host?.unreachable ?? null, skipped: host?.skipped ?? null, rescued: host?.rescued ?? null,
      ignored: host?.ignored ?? null, "saw-unreachable": host?.sawUnreachable ?? false,
    } };
  });
  return { data, outstanding, targets };
}

async function retry(request: Request, env: ControlEnv, run: ConfigureRun, who: Operator): Promise<Response> {
  who.authorize(run.workspace_id, "run:apply");
  const input = request.body ? await body(request) : {};
  const narrow = input["only-outstanding-hosts"] ?? false;
  if (typeof narrow !== "boolean") throw new HttpError(422, "Invalid retry scope");
  const spec = configureOperatorSpec(JSON.parse(run.spec));
  // Restrict retries to the previous resolved target identities.
  const { targets, outstanding } = await hostResults(env, run);
  const selected = narrow ? outstanding : targets;
  if (!selected.length) throw new HttpError(409, "No recorded targets are eligible for retry");
  spec.retryTargets = selected;
  validateConfigureSpec(spec);
  const key = request.headers.get("idempotency-key");
  if (key !== null) string(key, /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/, "idempotency key");
  const created = await env.DB.prepare(
    "INSERT INTO configure_runs (id,workspace_id,actor,pool,archive_key,spec,deadline_seconds,status,created_at," +
    " source_run,idempotency_key,archive_configuration_id,archive_transfer_id,archive_plain_size)" +
    " SELECT ?,w.id,?,r.pool,r.archive_key,?,r.deadline_seconds,'queued',unixepoch(),r.id,?," +
    " r.archive_configuration_id,r.archive_transfer_id,r.archive_plain_size" +
    " FROM workspaces w JOIN configure_runs r ON r.workspace_id=w.id" +
    " WHERE r.id=? AND r.status IN ('succeeded','failed','cancelled') AND" + available + applyGrant +
    " AND NOT EXISTS (SELECT 1 FROM configure_runs prior WHERE prior.actor=? AND prior.source_run=r.id AND prior.idempotency_key=?)" +
    " RETURNING *",
  ).bind("cfg-" + crypto.randomUUID(), who.id, JSON.stringify(spec), key, run.id,
    who.id, who.id, who.tokenHash ?? null, who.id, key).first<ConfigureRun>();
  if (created) return json(document(created), 201);
  const previous = key && await env.DB.prepare(
    "SELECT * FROM configure_runs WHERE actor=? AND source_run=? AND idempotency_key=?",
  ).bind(who.id, run.id, key).first<ConfigureRun>();
  if (!previous || previous.spec !== JSON.stringify(spec)) throw new HttpError(409, "Configure retry cannot be admitted");
  return json(document(previous));
}

function configureDetails(request: Request, env: ControlEnv, id: string, status: string): Response {
  const statuses = new Map([["queued", "pending"], ["running", "running"], ["stopping", "running"],
    ["succeeded", "finished"], ["failed", "errored"], ["cancelled", "canceled"]]);
  return json({ data: { id, type: "configures", attributes: { status: statuses.get(status) ?? status,
    "log-read-url": status === "unreachable" ? null : configureLogURL(request, env, id) } } });
}

export async function configureOperatorRoute(request: Request, env: ControlEnv, path: string[], who: Operator): Promise<Response | null> {
  if (path[0] === "workspaces" && path.length === 3 && workspaceIDPattern.test(path[1])) {
    if (path[2] === "configure-after-apply") return optIn(request, env, path[1], who);
    if (path[2] === "configure-runs" && request.method === "POST") return admit(request, env, path[1], who);
  }
  if (!configureIDPattern.test(path[1] ?? "")) return null;
  if (path[0] === "configures" && path.length === 3 && path[2] === "log" && request.method === "GET") {
    const run = await lookup(env, path[1]);
    if (!run) throw new HttpError(404, "Configure run not found");
    who.authorize(run.workspace_id, "run:read");
    return serveConfigureLog(request, env, run.id);
  }
  if (path[0] !== "runs" && path[0] !== "configure-runs") return null;
  const native = path[0] === "configure-runs" || path[1].startsWith("cfg-");
  if (!native && !["host-results", "host-events", "configure", "configure-artifacts"].includes(path[2]) &&
      !(path[2] === "actions" && ["retry", "cancel"].includes(path[3]))) return null;
  const run = await lookup(env, path[1]);
  if (!run) {
    if (path[2] === "configure" && path.length === 3 && request.method === "GET" && !native) {
      const parent = await runByID(env, path[1]);
      who.authorize(parent.workspace_id, "run:read");
      const pending = parent.configure_effective && ["queued", "planning", "planned", "apply_queued", "applying"].includes(parent.status);
      return configureDetails(request, env, parent.id, pending ? "pending" : "unreachable");
    }
    if (native) throw new HttpError(404, "Configure run not found");
    return null;
  }
  if (request.method === "GET") {
    const rawHostEvent = path.length === 4 && path[2] === "host-events" &&
      (path[3] === "stream" || path[3] === "payloads");
    const rawArtifact = path.length === 4 && ["artifacts", "configure-artifacts"].includes(path[2]) &&
      (path[3] === "events" || path[3] === "payloads");
    who.authorize(run.workspace_id, rawHostEvent || rawArtifact ? "state:read" : "run:read");
    if (path.length === 2) return json(document(run, path[0] === "runs" ? "runs" : "configure-runs"));
    if (path.length === 3 && path[2] === "configure") {
      return configureDetails(request, env, run.parent_run_id ?? run.id, run.status);
    }
    if (path[2] === "host-events") {
      if (path.length === 3) return serveConfigureEvents(request, env, run.workspace_id, run.id, "failures");
      if (path.length === 4 && (path[3] === "stream" || path[3] === "payloads")) {
        return serveConfigureEvents(request, env, run.workspace_id, run.id, path[3]);
      }
    }
    if (path.length === 3 && path[2] === "host-results") {
      const { data, outstanding } = await hostResults(env, run);
      return json({ data, meta: { outstanding: { count: outstanding.length, hosts: outstanding.map(target => target.name) } } });
    }
    if (path.length === 4 && ["artifacts", "configure-artifacts"].includes(path[2])) {
      return readConfigureArtifact(env, run.workspace_id, run.id, path[3]);
    }
  }
  if (path.length === 4 && path[2] === "actions" && request.method === "POST") {
    if (path[3] === "retry") return retry(request, env, run, who);
    if (path[3] === "cancel") {
      who.admin();
      await cancelConfigure(env, run.workspace_id, run.id);
      return new Response(null, { status: 204 });
    }
  }
  throw new HttpError(404, "Not found");
}

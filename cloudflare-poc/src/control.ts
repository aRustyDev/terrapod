import { createHmac } from "node:crypto";
import { rootOutputs } from "./state-output-stream";
import { AwsClient } from "aws4fetch";
import { encryptedSize, plaintext } from "./envelope";
import { body, equalSecret, hash, HttpError, integer, json, now, record, requireBearer, string } from "./http";
import { admitRun, assignment, changeRun, claimRun, runByID, runLease, runnerArtifact, runResource, type Run } from "./runs";
import { listenerRoutes, registerListener } from "./listeners";
import { deleteHistoricalState } from "./state-lifecycle";
import { createConfigurationVersion, getConfigurationVersion, readConfigurationVersion, uploadConfigurationVersion } from "./configuration-versions";
import { joinListener, poolRoutes, revokeListener } from "./listener-enrollment";
import { identityActor, identityDiscovery, identityRoutes } from "./identity";
import { listWorkspaceRuns, tfeLogRoute, tfeRunRoutes } from "./tfe-runs";
import { updateWorkspacePools, workspacePoolInput, workspacePools } from "./workspace-pools";
import { deleteWorkspace, getDeletedWorkspace, listDeletedWorkspaces, restoredTransfer, restoreWorkspace } from "./deleted-workspaces";
import { configurationTransferRoute } from "./configuration-transfer";
import { upstreamArtifactTransferRoute } from "./upstream-artifact-transfer";
import { upstreamApplyResult, upstreamArtifactLease, upstreamPlanResult, upstreamPostResultArtifact,
  upstreamRunnerRead, upstreamRunnerWrite, upstreamStateDiverged } from "./upstream-runner";
import { operatorGatewayRoute, runnerGatewayRoute } from "./operator-gateway";

export interface StateEvent {
  id: string;
  workspace_id: string;
  kind: string;
  created_at: number;
  serial: number;
}

export interface ControlEnv {
  MAINTENANCE_MODE?: string;
  COMPUTE?: Fetcher;
  OPERATOR_GATEWAY?: Fetcher;
  WORKSPACE_LISTS: DurableObjectNamespace<import("./index").WorkspaceLists>;
  DB: D1Database;
  STATE: R2Bucket;
  STAGING: R2Bucket;
  ARTIFACTS: R2Bucket;
  SECRET_DOCS: R2Bucket;
  BROKER: Fetcher;
  LISTENER_CA?: Fetcher;
  SAML_HELPER?: Fetcher;
  AUTH_PROVIDERS?: string;
  STATE_EVENTS: DurableObjectNamespace;
  OUTBOX: Queue<StateEvent>;
  ADMIN_TOKEN: string;
  TRANSFER_TOKEN: string;
  RUNNER_TOKEN: string;
  GRANT_SIGNING_KEY: string;
  PUBLIC_URL?: string;
  TRANSFER_URL?: string;
  CONFIG_TRANSFER_URL?: string;
  QUALIFICATION_CHALLENGE_KEY?: string;
  OPERATOR_STATE_GATEWAY_ENABLED?: string;
  UPSTREAM_ARTIFACT_GATEWAY_ENABLED?: string;
  UPSTREAM_RUNNER_ENABLED?: string;
  PRIMARY_PRIVATE_RUNNER?: string;
  UPSTREAM_POLICY_DISABLED?: string;
  UPSTREAM_CLOUD_IDENTITY_DISABLED?: string;
  LOCAL_STAGING?: string;
  FIXTURE_TERRAPOD_VERSION?: string;
  FIXTURE_HTTP_TRANSFERS?: string;
  R2_ACCOUNT_ID?: string;
  R2_STAGING_BUCKET?: string;
  R2_STAGING_ACCESS_KEY_ID?: string;
  R2_STAGING_SECRET_ACCESS_KEY?: string;
  R2_STAGING_SESSION_TOKEN?: string;
}

interface Actor {
  id: string;
  workspace?: string;
  run?: boolean;
  grants?: Map<string, Set<string>>;
  identityTokenHash?: string;
  runnerLeaseHash?: string;
  runnerLeaseNonce?: string;
}

export interface Workspace {
  id: string;
  name: string;
  execution_mode: "local" | "remote";
  working_directory: string;
  engine_version: string;
  lock_owner: string | null;
  lock_id: string | null;
  lock_reason: string | null;
  fence: number;
  latest_version: string | null;
  state_diverged: number;
  created_at: number;
  pool_ids_json?: string;
}

interface StateVersion {
  id: string;
  workspace_id: string;
  actor: string;
  fence: number;
  serial: number;
  lineage: string;
  md5: string;
  grant_expires: number;
  committed_at: number | null;
  upload_id: string | null;
  object_key: string | null;
  plain_size: number | null;
  sha256: string | null;
  created_at: number;
}

interface Transfer {
  id: string;
  version_id: string;
  wrapped_key: string;
  expires_at: number;
}

const maxState = 256 * 1024 * 1024;
const grantTTL = 15 * 60;
const workspaceName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,89}$/;
const stateID = /^sv-[a-f0-9-]{36}$/;
const uploadID = /^upl-[a-f0-9-]{36}$/;
const md5Pattern = /^[a-f0-9]{32}$/;
const shaPattern = /^[a-f0-9]{64}$/;
const lineagePattern = /^[a-zA-Z0-9._:-]{1,128}$/;
const stateWriter = "((w.state_diverged = 1 AND w.lock_owner LIKE 'recovery:sv-%') OR (w.state_diverged = 0 AND (" +
  "(w.lock_owner LIKE 'operator:sv-%' AND EXISTS (SELECT 1 FROM state_versions op WHERE op.workspace_id = w.id" +
  " AND op.actor = w.lock_owner AND op.fence = w.fence AND op.operator_kind IS NOT NULL AND op.committed_at IS NULL" +
  " AND op.grant_expires > unixepoch() AND (op.operator_source IS NULL OR EXISTS (SELECT 1 FROM state_versions source" +
  " WHERE source.id = op.operator_source AND source.workspace_id = w.id AND source.committed_at IS NOT NULL AND source.deleted_at IS NULL))" +
  " AND (op.operator_principal NOT LIKE 'usr-%' OR EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id = g.principal_id" +
  " WHERE g.principal_id = op.operator_principal AND g.workspace_id = w.id AND g.capability = 'state:write'" +
  " AND t.token_hash = op.identity_token_hash AND t.revoked_at IS NULL AND t.expires_at > unixepoch()))" +
  " AND (op.operator_kind <> 'rollback' OR op.operator_principal NOT LIKE 'usr-%' OR EXISTS (SELECT 1 FROM identity_grants g" +
  " JOIN identity_tokens t ON t.principal_id = g.principal_id WHERE g.principal_id = op.operator_principal" +
  " AND g.workspace_id = w.id AND g.capability = 'state:read' AND t.token_hash = op.identity_token_hash" +
  " AND t.revoked_at IS NULL AND t.expires_at > unixepoch()))))" +
  " OR (w.lock_owner NOT LIKE 'operator:sv-%' AND (w.execution_mode = 'local' OR (w.execution_mode = 'remote' AND EXISTS (" +
  "SELECT 1 FROM managed_runs r WHERE w.lock_owner = 'run:' || r.id AND r.workspace_id = w.id" +
  " AND r.status = 'applying' AND r.lease_expires > unixepoch())))))))";

function id(prefix: string): string {
  return prefix + "-" + crypto.randomUUID();
}

function endpoint(request: Request, preferred?: string): URL {
  const url = new URL(preferred ?? request.url);
  return new URL(url.origin);
}

async function actor(request: Request, env: ControlEnv): Promise<Actor> {
  const header = request.headers.get("authorization") ?? "";
  if (env.ADMIN_TOKEN && equalSecret(header, "Bearer " + env.ADMIN_TOKEN)) return { id: "bootstrap-admin" };
  if (header.startsWith("Bearer runlease.")) {
    const run = await runLease(request, env);
    if (run.status !== "applying") throw new HttpError(403, "An active apply is required");
    if (!run.lease_hash || !run.lease_nonce) throw new HttpError(403, "An active apply lease is required");
    return { id: "run:" + run.id, workspace: run.workspace_id, run: true, runnerLeaseHash: run.lease_hash, runnerLeaseNonce: run.lease_nonce };
  }
  if (header.startsWith("Bearer cli.")) {
    const identity = await identityActor(request, env);
    if (!identity) throw new HttpError(401, "Authentication required");
    const rows = await env.DB.prepare("SELECT workspace_id, capability FROM identity_grants WHERE principal_id = ?")
      .bind(identity.id).all<{ workspace_id: string; capability: string }>();
    const grants = new Map<string, Set<string>>();
    for (const row of rows.results) {
      const capabilities = grants.get(row.workspace_id) ?? new Set<string>();
      capabilities.add(row.capability);
      grants.set(row.workspace_id, capabilities);
    }
    return { id: identity.id, grants, identityTokenHash: hash(header.slice(7)).toString("hex") };
  }
  if (!header.startsWith("Bearer ") || header.length > 256) throw new HttpError(401, "Authentication required");
  const row = await env.DB.prepare("SELECT principal, workspace_id FROM workspace_tokens WHERE hash = ?")
    .bind(hash(header.slice(7)).toString("hex")).first<{ principal: string; workspace_id: string }>();
  if (!row) throw new HttpError(401, "Authentication required");
  return { id: row.principal, workspace: row.workspace_id };
}

function admin(who: Actor): void {
  if (who.workspace || who.grants) throw new HttpError(403, "Administrator required");
}

async function privateRunnerOptedIn(env: ControlEnv, run: Run): Promise<boolean> {
  if (env.PRIMARY_PRIVATE_RUNNER !== "true" || !run.lease_owner || run.lease_owner === "hosted") return false;
  const match = await env.DB.prepare(
    "SELECT 1 FROM managed_runs r JOIN run_pool_assignments rp ON rp.run_id = r.id" +
    " JOIN listener_names ln ON ln.pool_id = rp.pool_id AND ln.listener_id = r.lease_owner" +
    " JOIN private_listeners l ON l.id = ln.listener_id AND l.revoked = 0" +
    " JOIN workspace_private_runner_opt_ins o ON o.workspace_id = r.workspace_id AND o.pool_id = rp.pool_id" +
    " JOIN workspace_pool_assignments wp ON wp.workspace_id = r.workspace_id AND wp.pool_id = rp.pool_id" +
    " WHERE r.id = ? AND r.lease_hash = ? AND r.lease_nonce = ? AND r.lease_expires > unixepoch()" +
    " AND r.status IN ('planning', 'applying') LIMIT 1",
  ).bind(run.id, run.lease_hash, run.lease_nonce).first();
  return Boolean(match);
}

function workspaceAllowed(who: Actor, workspaceID: string): void {
  if (who.workspace && who.workspace !== workspaceID) throw new HttpError(404, "Workspace not found");
  if (who.grants && !who.grants.has(workspaceID)) throw new HttpError(404, "Workspace not found");
}

function permitted(who: Actor, workspaceID: string, capability: string): boolean {
  const grants = who.grants?.get(workspaceID);
  return !who.grants || Boolean(grants?.has(capability) || (capability === "state:read-metadata" &&
    grants?.has("state:read")));
}

function requireCapability(who: Actor, workspaceID: string, capability: string): void {
  workspaceAllowed(who, workspaceID);
  if (!permitted(who, workspaceID, capability)) throw new HttpError(403, "Workspace capability required");
}

async function workspace(env: ControlEnv, who: Actor, key: string, field: "id" | "name" = "id"): Promise<Workspace> {
  const row = await env.DB.prepare("SELECT w.*, COALESCE((SELECT json_group_array(pool_id) FROM" +
    " (SELECT pool_id FROM workspace_pool_assignments WHERE workspace_id = w.id ORDER BY priority)), '[]') AS pool_ids_json" +
    " FROM workspaces w WHERE w.deleted_at IS NULL AND w." + field + " = ?").bind(key).first<Workspace>();
  if (!row) throw new HttpError(404, "Workspace not found");
  workspaceAllowed(who, row.id);
  return row;
}

async function version(env: ControlEnv, key: string): Promise<StateVersion> {
  const row = await env.DB.prepare("SELECT s.* FROM state_versions s JOIN workspaces w ON w.id = s.workspace_id" +
    " WHERE s.id = ? AND s.deleted_at IS NULL AND w.deleted_at IS NULL").bind(key).first<StateVersion>();
  if (!row) throw new HttpError(404, "State version not found");
  return row;
}

function resource(type: string, resourceID: string, attributes: Record<string, unknown>) {
  return { type, id: resourceID, attributes };
}

function encryptedValue(value: unknown): boolean {
  if (value === null) return true;
  if (typeof value === "string") return /^ENC\[AES256_GCM,.+\]$/.test(value);
  if (Array.isArray(value)) return value.every(encryptedValue);
  if (typeof value === "object") return Object.values(value).every(encryptedValue);
  return false;
}

function validateSopsDocument(document: string): void {
  try {
    const { sops, ...values } = record(JSON.parse(document));
    const metadata = record(sops);
    if (typeof metadata.mac !== "string" || !encryptedValue(metadata.mac) ||
        !Array.isArray(metadata.age) || metadata.age.length === 0 || !encryptedValue(values)) {
      throw new Error("Document fields are not fully encrypted");
    }
  } catch {
    throw new HttpError(422, "Expected a fully encrypted SOPS age document");
  }
}

function workspaceResource(ws: Workspace, who: Actor, request: Request) {
  const tfe = /^\/api\/(?:tfe\/v2|v2)\//.test(new URL(request.url).pathname);
  const pools = JSON.parse(ws.pool_ids_json ?? "[]") as string[];
  return {
    ...resource("workspaces", ws.id, {
      name: ws.name,
      ...(!tfe ? { engine: "terraform" } : {}),
      description: "",
      ...(!tfe ? { "execution-backend": "terraform", "resource-cpu": "1", "resource-memory": "2Gi", "ansible-collections": [] } : {}),
      "execution-mode": tfe && ws.execution_mode === "remote" ? "agent" : ws.execution_mode,
      "auto-apply": false,
      "allow-destroy-plan": true,
      "terraform-version": ws.engine_version,
      ...(!tfe ? { "engine-version": ws.engine_version, "auto-apply-mode": "never" } : {}),
      "working-directory": ws.working_directory,
      "agent-pool-id": pools[0] ?? null,
      "agent-pool-ids": pools,
      "operations": ws.execution_mode !== "local",
      locked: ws.lock_owner !== null,
      "lock-reason": ws.lock_owner !== null ? ws.lock_reason : null,
      "locked-by": ws.lock_owner !== null ? ws.lock_owner : null,
      "state-diverged": Boolean(ws.state_diverged),
      "created-at": new Date(ws.created_at * 1000).toISOString(),
      permissions: { "can-update": who.grants ? permitted(who, ws.id, "workspace:write") : !who.workspace,
        "can-queue-run": permitted(who, ws.id, "run:plan"),
        "can-queue-apply": permitted(who, ws.id, "run:apply"),
        "can-queue-destroy": permitted(who, ws.id, "run:apply-destroy"),
        "can-lock": permitted(who, ws.id, "workspace:lock"), "can-unlock": permitted(who, ws.id, "workspace:lock"),
        "can-force-unlock": who.grants ? permitted(who, ws.id, "workspace:force-unlock") : !who.workspace },
    }),
    relationships: {
      organization: { data: { type: "organizations", id: "default" } },
      "current-state-version": { data: ws.latest_version ? { type: "state-versions", id: ws.latest_version } : null },
    },
  };
}

function signature(env: ControlEnv, purpose: string, key: string, expires: number): string {
  if (!env.GRANT_SIGNING_KEY || env.GRANT_SIGNING_KEY.length < 32) throw new Error("Grant signer is not configured");
  return createHmac("sha256", env.GRANT_SIGNING_KEY).update([purpose, key, expires].join("\n")).digest("base64url");
}

function grant(env: ControlEnv, purpose: string, key: string, expires: number): string {
  return expires + "." + signature(env, purpose, key, expires);
}

function verifyGrant(env: ControlEnv, purpose: string, key: string, token: unknown): number {
  if (typeof token !== "string" || !/^\d{10}\.[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new HttpError(403, "Invalid transfer grant");
  }
  const expires = Number(token.slice(0, 10));
  if (expires <= now() || !equalSecret(token, grant(env, purpose, key, expires))) {
    throw new HttpError(403, "Invalid or expired transfer grant");
  }
  return expires;
}

function signedURL(base: URL, path: string, token: string): string {
  const url = new URL(path, base);
  url.searchParams.set("token", token);
  return url.href;
}

function stateResource(request: Request, env: ControlEnv, sv: StateVersion, issueUpload = false, allowDownload = true) {
  const url = endpoint(request, env.PUBLIC_URL);
  const transfer = endpoint(request, env.TRANSFER_URL ?? env.PUBLIC_URL);
  const base = "/api/tfe/v2/state-versions/" + sv.id;
  const canUpload = issueUpload && !sv.committed_at && sv.grant_expires > now();
  const canDownload = sv.committed_at !== null;
  const download = canDownload && allowDownload ? signedURL(url, base + "/download", grant(env, "download", sv.id, now() + 60)) : null;
  const upload = canUpload ? signedURL(transfer, base + "/content", grant(env, "upload", sv.id, sv.grant_expires)) : null;
  const jsonUpload = canUpload ? signedURL(transfer, base + "/json-content", grant(env, "json-upload", sv.id, sv.grant_expires)) : null;
  return resource("state-versions", sv.id, {
    serial: sv.serial,
    lineage: sv.lineage,
    md5: sv.md5,
    status: canDownload ? "finalized" : "pending",
    "hosted-state-download-url": download,
    "hosted-json-state-download-url": null,
    "hosted-state-upload-url": upload,
    "hosted-json-state-upload-url": jsonUpload,
    "resources-processed": canDownload,
    "state-size": sv.plain_size,
    "created-at": new Date(sv.created_at * 1000).toISOString(),
  });
}

async function reserve(request: Request, env: ControlEnv, ws: Workspace, who: Actor): Promise<Response> {
  if (ws.state_diverged || (ws.execution_mode === "remote") !== Boolean(who.run) || ws.lock_owner !== who.id) {
    throw new HttpError(409, "The workspace execution mode and lock must authorize this writer");
  }
  const input = record(record((await body(request)).data).attributes);
  if (input.force === true) throw new HttpError(422, "Forced state versions require the recovery operation");
  const serial = integer(input.serial, 0, Number.MAX_SAFE_INTEGER, "state serial");
  const lineage = string(input.lineage, lineagePattern, "state lineage");
  const md5 = string(input.md5, md5Pattern, "state digest");
  const previous = ws.latest_version ? await version(env, ws.latest_version) : null;
  if (previous && (previous.lineage !== lineage || previous.serial >= serial)) {
    throw new HttpError(409, "State lineage or serial conflicts with the current version");
  }
  const created = now();
  const key = id("sv");
  const reservation = await env.DB.prepare(
    "INSERT INTO state_versions (id, workspace_id, actor, fence, serial, lineage, md5, grant_expires, created_at, identity_token_hash, runner_lease_hash, runner_lease_nonce)" +
    " SELECT ?, w.id, ?, w.fence, ?, ?, ?, ?, ?, ?, ?, ? FROM workspaces w WHERE w.id = ? AND w.lock_owner = ?" +
    " AND w.fence = ? AND w.latest_version IS ? AND " + stateWriter +
    (who.grants ? " AND EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id = g.principal_id" +
      " WHERE g.principal_id = ? AND g.workspace_id = w.id AND g.capability = 'state:write' AND t.token_hash = ? AND t.revoked_at IS NULL AND t.expires_at > unixepoch())" : "") +
    (who.run ? " AND EXISTS (SELECT 1 FROM managed_runs r WHERE 'run:' || r.id = w.lock_owner AND r.workspace_id = w.id AND r.status = 'applying' AND r.lease_hash = ? AND r.lease_nonce = ? AND r.lease_expires > unixepoch())" : "") +
    " RETURNING *",
  ).bind(key, who.id, serial, lineage, md5, created + grantTTL, created, who.identityTokenHash ?? null, who.runnerLeaseHash ?? null, who.runnerLeaseNonce ?? null, ws.id, who.id, ws.fence, ws.latest_version,
    ...(who.grants ? [who.id, who.identityTokenHash] : []), ...(who.run ? [who.runnerLeaseHash, who.runnerLeaseNonce] : [])).first<StateVersion>();
  if (!reservation) throw new HttpError(409, "Workspace lock or current state changed");
  return json({ data: stateResource(request, env, reservation, true) }, 201);
}

async function recoverState(request: Request, env: ControlEnv, ws: Workspace, who: Actor): Promise<Response> {
  admin(who);
  const input = await body(request);
  const previous = input["expected-state-version"] === null ? null :
    string(input["expected-state-version"], stateID, "expected state version");
  const reason = string(input.reason, /^[\s\S]{1,500}$/, "recovery reason").trim();
  if (!reason) throw new HttpError(422, "A recovery reason is required");
  const serial = integer(input.serial, 0, Number.MAX_SAFE_INTEGER, "recovery serial");
  const lineage = string(input.lineage, lineagePattern, "recovery lineage");
  const md5 = string(input.md5, md5Pattern, "recovery digest");
  const key = id("sv");
  const created = now();
  const reservation = await env.DB.prepare(
    "INSERT INTO state_versions (id, workspace_id, actor, fence, serial, lineage, md5, grant_expires, created_at, recovery_reason)" +
    " SELECT ?, w.id, ?, w.fence + 1, ?, ?, ?, ?, ?, ? FROM workspaces w" +
    " LEFT JOIN state_versions previous ON previous.id = w.latest_version" +
    " WHERE w.id = ? AND w.state_diverged = 1 AND w.lock_owner IS NULL AND w.latest_version IS ?" +
    " AND (previous.id IS NULL OR (previous.serial < ? AND previous.lineage = ?)) RETURNING *",
  ).bind(key, "recovery:" + key, serial, lineage, md5, created + grantTTL, created, reason, ws.id, previous, serial, lineage)
    .first<StateVersion>();
  if (!reservation) throw new HttpError(409, "Workspace state or recovery fence changed");
  return json({ data: stateResource(request, env, reservation, true) }, 201);
}

async function broker(env: ControlEnv, action: "wrap" | "unwrap", context: string, wrapped?: string) {
  const response = await env.BROKER.fetch("https://broker/" + action, {
    method: "POST",
    body: JSON.stringify({ context, wrapped }),
  });
  if (!response.ok) throw new HttpError(503, "State key broker unavailable");
  return response.json<{ key: string; wrapped?: string }>();
}

// Output reads are bounded independently of raw state downloads to keep parsing
// within the Worker memory budget. The committed D1 row selects the object.
async function openState(env: ControlEnv, sv: StateVersion): Promise<ReadableStream<Uint8Array>> {
  if (!sv.committed_at || !sv.object_key || !sv.upload_id || !sv.plain_size) throw new HttpError(404, "State content not found");
  const transfer = await getTransfer(env, sv.upload_id, sv.id);
  const object = await env.STATE.get(sv.object_key);
  if (!object) throw new HttpError(503, "Committed state content is unavailable");
  const { key } = await broker(env, "unwrap", transfer.id, transfer.wrapped_key);
  return plaintext(object.body, key, sv.plain_size);
}

async function stateOutputs(env: ControlEnv, sv: StateVersion): Promise<Array<{ name: string; attributes: Record<string, unknown> }>> {
  if (!sv.committed_at || !sv.object_key || !sv.upload_id || !sv.plain_size) throw new HttpError(404, "State content not found");
  const outputs = await rootOutputs(await openState(env, sv));
  if (outputs === undefined || outputs === null) return [];
  if (typeof outputs !== "object" || Array.isArray(outputs) || JSON.isRawJSON(outputs)) throw new HttpError(503, "State outputs are invalid");
  return Object.entries(outputs).sort(([a], [b]) => {
    const left = Array.from(a, c => c.codePointAt(0)!);
    const right = Array.from(b, c => c.codePointAt(0)!);
    for (let i = 0; i < Math.min(left.length, right.length); i++) if (left[i] !== right[i]) return left[i] - right[i];
    return left.length - right.length;
  }).map(([name, raw]) => {
    if (!/^[^/\s]+$/.test(name)) throw new HttpError(503, "State output name is invalid");
    const entry: Record<string, unknown> = raw && typeof raw === "object" && !Array.isArray(raw) && !JSON.isRawJSON(raw)
      ? raw as Record<string, unknown> : { value: raw };
    const detailed = entry.type ?? null;
    const head = typeof detailed === "string" ? detailed : Array.isArray(detailed) && typeof detailed[0] === "string" ? detailed[0] : "";
    const coarse: Record<string, string> = { list: "array", set: "array", tuple: "array", object: "object", map: "object" };
    return { name, attributes: { name, sensitive: Boolean(entry.sensitive), type: coarse[head] ?? head, "detailed-type": detailed, value: entry.value ?? null } };
  });
}

function outputResource(sv: StateVersion, output: { name: string; attributes: Record<string, unknown> }, reveal: boolean) {
  const attrs = { ...output.attributes };
  if (!reveal && attrs.sensitive) delete attrs.value;
  return resource("state-version-outputs", `wsout-${sv.id.slice(3)}:${output.name}`, attrs);
}

async function download(request: Request, env: ControlEnv, sv: StateVersion): Promise<Response> {
  const ticket = new URL(request.url).searchParams.get("token");
  if (ticket) verifyGrant(env, "download", sv.id, ticket);
  else requireCapability(await actor(request, env), sv.workspace_id, "state:read");
  if (!sv.object_key || !sv.upload_id || !sv.plain_size) throw new HttpError(404, "State content not found");
  return new Response(await openState(env, sv), {
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(sv.plain_size),
      "cache-control": "private, no-store",
    },
  });
}

async function getTransfer(env: ControlEnv, key: string, versionID: string): Promise<Transfer> {
  const row = await restoredTransfer<Transfer>(env, key, versionID);
  if (!row) throw new HttpError(404, "Transfer not found");
  return row;
}

function stageKey(sv: StateVersion, transfer: Transfer): string {
  return sv.workspace_id + "/" + sv.id + "/" + transfer.id + ".tps";
}

async function storageGrant(request: Request, env: ControlEnv, sv: StateVersion, transfer: Transfer): Promise<string> {
  if (env.LOCAL_STAGING === "true") {
    return new URL("/internal/transfers/" + sv.id + "/stage/" + transfer.id, endpoint(request, env.PUBLIC_URL)).href;
  }
  if (!env.R2_STAGING_ACCESS_KEY_ID || !env.R2_STAGING_SECRET_ACCESS_KEY ||
      !env.R2_STAGING_BUCKET || !env.R2_ACCOUNT_ID) throw new HttpError(503, "Staging signer unavailable");
  const client = new AwsClient({
    accessKeyId: env.R2_STAGING_ACCESS_KEY_ID,
    secretAccessKey: env.R2_STAGING_SECRET_ACCESS_KEY,
    sessionToken: env.R2_STAGING_SESSION_TOKEN,
    service: "s3",
    region: "auto",
  });
  const url = new URL("https://" + env.R2_ACCOUNT_ID + ".r2.cloudflarestorage.com/" +
    env.R2_STAGING_BUCKET + "/" + stageKey(sv, transfer));
  url.searchParams.set("X-Amz-Expires", String(transfer.expires_at - now()));
  const signed = await client.sign(url.href, {
    method: "PUT",
    headers: { "content-type": "application/octet-stream", "if-none-match": "*" },
    aws: { signQuery: true, allHeaders: true },
  });
  return signed.url;
}

async function startTransfer(request: Request, env: ControlEnv, sv: StateVersion, token: unknown): Promise<Response> {
  const expiry = verifyGrant(env, "upload", sv.id, token);
  if (expiry !== sv.grant_expires) throw new HttpError(403, "Superseded upload grant");
  const current = await env.DB.prepare(
    "SELECT w.id FROM workspaces w JOIN state_versions proposed ON proposed.id = ? WHERE w.id = ? AND w.lock_owner = ? AND w.fence = ? AND " + stateWriter +
    " AND (proposed.actor NOT LIKE 'run:%' OR EXISTS (SELECT 1 FROM managed_runs r WHERE 'run:' || r.id = proposed.actor AND r.workspace_id = w.id" +
    " AND r.status = 'applying' AND r.lease_hash = proposed.runner_lease_hash AND r.lease_nonce = proposed.runner_lease_nonce AND r.lease_expires > unixepoch()))",
  ).bind(sv.id, sv.workspace_id, sv.actor, sv.fence).first();
  if (!sv.committed_at && !current) {
    throw new HttpError(409, "Workspace lock fence expired");
  }
  const transferID = id("upl");
  const { key, wrapped } = await broker(env, "wrap", transferID);
  if (!wrapped) throw new Error("Missing wrapped key");
  const transfer: Transfer = { id: transferID, version_id: sv.id, wrapped_key: wrapped, expires_at: expiry };
  const uploadURL = await storageGrant(request, env, sv, transfer);
  await env.DB.prepare("INSERT INTO transfers (id, version_id, wrapped_key, expires_at) VALUES (?, ?, ?, ?)")
    .bind(transferID, sv.id, wrapped, expiry).run();
  return Response.json({
    transferId: transferID, key, uploadURL, local: env.LOCAL_STAGING === "true",
    maxBytes: maxState, expectedMD5: sv.md5, lineage: sv.lineage, serial: sv.serial,
  });
}

async function finishTransfer(env: ControlEnv, sv: StateVersion, transfer: Transfer, input: Record<string, unknown>): Promise<Response> {
  const size = integer(input.size, 1, maxState, "state size");
  const md5 = string(input.md5, md5Pattern, "state digest");
  const sha256 = string(input.sha256, shaPattern, "state SHA-256");
  if (input.serial !== sv.serial || input.lineage !== sv.lineage || md5 !== sv.md5) {
    throw new HttpError(422, "Staged content does not match the signed state declaration");
  }
  if (sv.committed_at) {
    if (sv.sha256 === sha256 && sv.plain_size === size) return new Response(null, { status: 200 });
    throw new HttpError(409, "State version already committed with different content");
  }
  if (transfer.expires_at <= now()) throw new HttpError(403, "Upload expired");

  const key = stageKey(sv, transfer);
  const object = await env.STAGING.get(key);
  if (!object) throw new HttpError(409, "Staged content is missing");
  if (object.size !== encryptedSize(size) || input.etag !== object.httpEtag) {
    await object.body.cancel();
    throw new HttpError(422, "Staged object receipt does not match");
  }

  const stored = await env.STATE.put(key, object.body, {
    onlyIf: { etagDoesNotMatch: "*" },
    customMetadata: { sha256 },
  });
  if (!stored) {
    const existing = await env.STATE.head(key);
    if (existing?.size !== object.size || existing.customMetadata?.sha256 !== sha256) {
      throw new HttpError(409, "Canonical object already exists with different content");
    }
  }

  const committed = await env.DB.prepare(
    "UPDATE state_versions AS proposed SET committed_at = ?, upload_id = ?, object_key = ?, plain_size = ?, sha256 = ?" +
    " WHERE proposed.id = ? AND proposed.committed_at IS NULL AND proposed.deleted_at IS NULL" +
    " AND (proposed.actor NOT LIKE 'usr-%' OR EXISTS (SELECT 1 FROM identity_grants g WHERE g.principal_id = proposed.actor" +
    " AND g.workspace_id = proposed.workspace_id AND g.capability = 'state:write'))" +
    " AND (proposed.actor NOT LIKE 'usr-%' OR EXISTS (SELECT 1 FROM identity_tokens t WHERE t.token_hash = proposed.identity_token_hash" +
    " AND t.principal_id = proposed.actor AND t.revoked_at IS NULL AND t.expires_at > unixepoch()))" +
    " AND (proposed.actor NOT LIKE 'run:%' OR EXISTS (SELECT 1 FROM managed_runs r WHERE 'run:' || r.id = proposed.actor" +
    " AND r.workspace_id = proposed.workspace_id AND r.status = 'applying' AND r.lease_hash = proposed.runner_lease_hash" +
    " AND r.lease_nonce = proposed.runner_lease_nonce AND r.lease_expires > unixepoch()))" +
    " AND EXISTS (SELECT 1 FROM transfers t WHERE t.id = ? AND t.expires_at > unixepoch()) AND EXISTS (" +
    " SELECT 1 FROM workspaces w LEFT JOIN state_versions previous ON previous.id = w.latest_version" +
    " WHERE w.id = proposed.workspace_id AND w.lock_owner = proposed.actor AND w.fence = proposed.fence" +
    " AND " + stateWriter + " AND (previous.id IS NULL OR" +
    " (previous.serial < proposed.serial AND previous.lineage = proposed.lineage))) RETURNING id",
  ).bind(now(), transfer.id, key, size, sha256, sv.id, transfer.id).first<{ id: string }>();
  if (!committed) {
    const winner = await version(env, sv.id);
    if (winner.committed_at && winner.sha256 === sha256 && winner.plain_size === size) {
      return new Response(null, { status: 200 });
    }
    throw new HttpError(409, "Workspace lock, lineage, or state version advanced");
  }
  return new Response(null, { status: 200 });
}

async function transferRoutes(request: Request, env: ControlEnv, pathname: string): Promise<Response> {
  requireBearer(request, env.TRANSFER_TOKEN);
  if (pathname === "/internal/transfers/ready" && request.method === "GET") {
    await env.STAGING.head(".readiness");
    return new Response(null, { status: 204 });
  }
  const [versionID, action, transferID, extra] = pathname.slice("/internal/transfers/".length).split("/");
  if (!stateID.test(versionID) || extra) throw new HttpError(404, "Not found");
  const sv = await version(env, versionID);
  if (request.method === "POST" && action === "start" && !transferID) {
    return startTransfer(request, env, sv, (await body(request)).token);
  }
  if (request.method === "POST" && action === "json-content" && !transferID) {
    verifyGrant(env, "json-upload", sv.id, (await body(request)).token);
    return new Response(null, { status: 200 });
  }
  if (!transferID || !uploadID.test(transferID)) throw new HttpError(404, "Not found");
  const transfer = await getTransfer(env, transferID, sv.id);
  if (request.method === "POST" && action === "commit") {
    return finishTransfer(env, sv, transfer, await body(request));
  }
  if (request.method === "PUT" && action === "stage" && env.LOCAL_STAGING === "true") {
    if (transfer.expires_at <= now()) throw new HttpError(403, "Upload expired");
    const size = Number(request.headers.get("content-length"));
    if (!request.body || !Number.isSafeInteger(size) || size < 36 || size > encryptedSize(maxState)) {
      throw new HttpError(413, "Invalid ciphertext size");
    }
    const object = await env.STAGING.put(stageKey(sv, transfer), request.body, { onlyIf: { etagDoesNotMatch: "*" } });
    if (!object) throw new HttpError(409, "Object already staged");
    return new Response(null, { status: 200, headers: { etag: object.httpEtag } });
  }
  throw new HttpError(404, "Not found");
}

export async function sweepExpiredTransfers(env: ControlEnv): Promise<void> {
  await env.DB.prepare(
    "UPDATE workspaces AS w SET lock_owner = NULL, fence = fence + 1 WHERE lock_owner LIKE 'recovery:sv-%'" +
    " AND EXISTS (SELECT 1 FROM state_versions sv WHERE sv.id = substr(w.lock_owner, 10)" +
    " AND sv.grant_expires <= unixepoch() AND sv.committed_at IS NULL AND sv.fence = w.fence)",
  ).run();
  const expired = await env.DB.prepare(
    "SELECT t.id, t.version_id, s.workspace_id, s.upload_id FROM transfers t JOIN state_versions s ON s.id = t.version_id" +
    " WHERE t.expires_at < ? AND t.cleaned_at IS NULL ORDER BY t.expires_at LIMIT 30",
  ).bind(now() - 3600).all<{
    id: string; version_id: string; workspace_id: string; upload_id: string | null;
  }>();
  for (const row of expired.results) {
    const objectKey = row.workspace_id + "/" + row.version_id + "/" + row.id + ".tps";
    await env.STAGING.delete(objectKey);
    // A transfer past its deadline cannot win the guarded state commit.
    if (row.upload_id !== row.id) await env.STATE.delete(objectKey);
    await env.DB.prepare("UPDATE transfers SET cleaned_at = ? WHERE id = ? AND cleaned_at IS NULL").bind(now(), row.id).run();
  }
}

async function lock(request: Request, env: ControlEnv, ws: Workspace, who: Actor, action: string): Promise<Response> {
  if (who.run) throw new HttpError(403, "A runner cannot manage manual workspace locks");
  if (ws.state_diverged) throw new HttpError(409, "Workspace requires state recovery");
  let result: Workspace | null;
  if (action === "lock") {
    const input: Record<string, unknown> = request.body ? await body(request, 64 * 1024).catch(() => ({})) : {};
    const reasonValue = [input.reason, input.Info, input.Operation]
      .find(value => typeof value === "string" && value.trim());
    const reason = typeof reasonValue === "string" ? reasonValue.trim().slice(0, 1000) : null;
    const lockID = typeof input.ID === "string" && input.ID ? input.ID : "lock-" + who.id;
    result = await env.DB.prepare(
      "UPDATE workspaces SET lock_owner = ?, lock_id = ?, lock_reason = ?, fence = fence + 1 WHERE id = ? AND lock_owner IS NULL" +
      " AND state_diverged = 0" +
      (who.grants ? " AND EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id = g.principal_id" +
        " WHERE g.principal_id = ? AND g.workspace_id = workspaces.id AND g.capability = 'workspace:lock' AND t.token_hash = ? AND t.revoked_at IS NULL AND t.expires_at > unixepoch())" : "") +
      " RETURNING *",
    ).bind(who.id, lockID, reason, ws.id, ...(who.grants ? [who.id, who.identityTokenHash] : [])).first<Workspace>();
  } else {
    if (action === "force-unlock") {
      if (who.grants) requireCapability(who, ws.id, "workspace:force-unlock");
      else admin(who);
    }
    const condition = action === "force-unlock" ? "1" : "(lock_owner IS NULL OR lock_owner = ? OR ? = 1)";
    const values = action === "force-unlock" ? [ws.id] : [ws.id, who.id, who.workspace || who.grants ? 0 : 1];
    result = await env.DB.prepare(
      "UPDATE workspaces SET lock_owner = NULL, lock_id = NULL, lock_reason = NULL," +
      " fence = fence + (lock_owner IS NOT NULL) WHERE id = ? AND state_diverged = 0" +
      " AND (lock_owner IS NULL OR lock_owner NOT LIKE 'run:%') AND " +
      condition + (who.grants ? " AND EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id = g.principal_id" +
        " WHERE g.principal_id = ? AND g.workspace_id = workspaces.id AND g.capability = ? AND t.token_hash = ? AND t.revoked_at IS NULL AND t.expires_at > unixepoch())" : "") + " RETURNING *",
    ).bind(...values, ...(who.grants ? [who.id, action === "force-unlock" ? "workspace:force-unlock" : "workspace:lock", who.identityTokenHash] : [])).first<Workspace>();
  }
  if (!result) throw new HttpError(409, "Workspace lock conflict");
  result.pool_ids_json = JSON.stringify(await workspacePools(env, ws.id));
  return json({ data: workspaceResource(result, who, request) });
}

function workingDirectory(value: unknown): string {
  if (typeof value !== "string" || value.length > 1024 || value.includes("..") || /[\\\x00-\x1f\x7f]/.test(value)) {
    throw new HttpError(422, "Invalid working directory");
  }
  return value.trim().replace(/^\/+|\/+$/g, "");
}

function executionMode(value: unknown): "local" | "remote" {
  const mode = string(value, /^(local|remote|agent)$/, "execution mode");
  return mode === "agent" ? "remote" : mode as "local" | "remote";
}

function validateNativeWorkspaceAttributes(request: Request, attrs: Record<string, unknown>, data: Record<string, unknown>, currentMode = "remote"): void {
  if (!/^\/api\/(?:v1|terrapod\/v1)\//.test(new URL(request.url).pathname)) return;
  if (data.relationships !== undefined && Object.keys(record(data.relationships)).length) throw new HttpError(422, "Unsupported workspace relationship");
  const supported = new Set(["name", "engine", "execution-mode", "working-directory", "agent-pool-id", "agent-pool-ids", "engine-version", "terraform-version", "auto-apply-mode"]);
  const defaults: Record<string, unknown> = {
    "execution-backend": "terraform", "resource-cpu": "1", "resource-memory": "2Gi",
    "ai-policy-mode": "default", "ai-summary-mode": "default",
    ...Object.fromEntries(["ai-summary-context", "config-directory", "default-run-kind", "scheduled-configure-cron",
      "scheduled-configure-timezone", "slack-channel", "vcs-branch", "vcs-connection-id", "vcs-repo-url"].map(key => [key, ""])),
    ...Object.fromEntries(["allow-fork-pr-plans", "auto-configure-enabled", "auto-merge", "configure-after-apply",
      "configure-all-hosts", "configure-enabled", "debug-mode", "drift-detection-enabled", "dynamic-inventory-enabled",
      "inventory-scripts-enabled", "plan-apply-enabled", "pulumi-bind-plan", "scheduled-configure-enabled", "terragrunt-enabled"].map(key => [key, false])),
  };
  if (attrs["auto-apply-mode"] !== undefined && attrs["auto-apply-mode"] !== "never") throw new HttpError(422, "Unsupported auto-apply mode");
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "plan-apply-enabled" && value === false && (attrs["execution-mode"] ?? currentMode) !== "local") throw new HttpError(422, "Unsupported workspace attribute");
    if (supported.has(key)) continue;
    if (key in defaults && value === defaults[key]) continue;
    if (key === "labels" && value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0) continue;
    if (key === "ansible-collections" && Array.isArray(value) && value.length === 0) continue;
    throw new HttpError(422, "Unsupported workspace attribute: " + key);
  }
}

function workspaceVersion(attrs: Record<string, unknown>): string | null {
  const engine = attrs["engine-version"];
  const terraform = attrs["terraform-version"];
  if (engine === undefined && terraform === undefined) return null;
  if (engine === null || terraform === null) throw new HttpError(422, "Invalid workspace version");
  if (engine !== undefined && terraform !== undefined && engine !== terraform) throw new HttpError(422, "Conflicting workspace versions");
  const value = engine ?? terraform;
  if (typeof value !== "string" || !/^(latest|\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)$/.test(value)) throw new HttpError(422, "Invalid workspace version");
  return value;
}

async function createWorkspace(request: Request, env: ControlEnv, who: Actor): Promise<Response> {
  admin(who);
  const data = record((await body(request)).data);
  const attrs = record(data.attributes);
  validateNativeWorkspaceAttributes(request, attrs, data);
  const name = string(attrs.name, workspaceName, "workspace name");
  if (attrs.engine !== undefined && attrs.engine !== "terraform") throw new HttpError(422, "Unsupported workspace engine");
  const mode = executionMode(attrs["execution-mode"] ?? "remote");
  const directory = workingDirectory(attrs["working-directory"] ?? "");
  const version = workspaceVersion(attrs) ?? "latest";
  if (mode !== "local" && version !== "latest") throw new HttpError(422, "Remote workspace version selection is unsupported");
  const pools = workspacePoolInput(attrs);
  const workspaceID = id("ws");
  const nonce = pools === undefined ? null : crypto.randomUUID();
  const insert = env.DB.prepare(
    "INSERT INTO workspaces (id, name, execution_mode, working_directory, engine_version, pool_update_nonce, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(name) DO NOTHING RETURNING *",
  ).bind(workspaceID, name, mode, directory, version, nonce, now());
  const ws = pools === undefined ? await insert.first<Workspace>() : await updateWorkspacePools(env, insert, workspaceID, nonce!, pools);
  if (!ws) throw new HttpError(422, "Workspace name already exists");
  ws.pool_ids_json = JSON.stringify(pools ?? []);
  return json({ data: workspaceResource(ws, who, request) }, 201);
}

async function workspaceRoutes(request: Request, env: ControlEnv, who: Actor, path: string[]): Promise<Response> {
  const ws = await workspace(env, who, path[1]);
  if (path.length === 2 && request.method === "DELETE") {
    if (who.grants) requireCapability(who, ws.id, "workspace:delete");
    else admin(who);
    return deleteWorkspace(env, ws.id, who.id, who.identityTokenHash);
  }
  if (path.length === 2 && request.method === "GET") {
    requireCapability(who, ws.id, "workspace:read");
    const resource = workspaceResource(ws, who, request);
    const pools = await workspacePools(env, ws.id);
    Object.assign(resource.attributes, { "agent-pool-id": pools[0] ?? null, "agent-pool-ids": pools });
    return json({ data: resource });
  }
  if (path.length === 2 && request.method === "PATCH") {
    if (who.grants) requireCapability(who, ws.id, "workspace:write");
    else admin(who);
    const data = record((await body(request)).data);
    const attrs = record(data.attributes);
    validateNativeWorkspaceAttributes(request, attrs, data, ws.execution_mode);
    if (attrs.engine !== undefined) throw new HttpError(422, "Workspace engine cannot be changed");
    const name = attrs.name === undefined ? null : string(attrs.name, workspaceName, "workspace name");
    const mode = attrs["execution-mode"] === undefined ? null : executionMode(attrs["execution-mode"]);
    const directory = attrs["working-directory"] === undefined ? null : workingDirectory(attrs["working-directory"]);
    const version = workspaceVersion(attrs);
    const pools = workspacePoolInput(attrs);
    const nonce = pools === undefined ? null : crypto.randomUUID();
    const update = env.DB.prepare(
      "UPDATE workspaces SET name = COALESCE(?, name), execution_mode = COALESCE(?, execution_mode), working_directory = COALESCE(?, working_directory), engine_version = COALESCE(?, engine_version), pool_update_nonce = COALESCE(?, pool_update_nonce) WHERE id = ?" +
      " AND (COALESCE(?, execution_mode) = 'local' OR COALESCE(?, engine_version) = 'latest')" +
      " AND (? IS NULL OR ? = execution_mode OR (lock_owner IS NULL AND state_diverged = 0))" +
      " AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM workspaces other WHERE other.name = ? AND other.id <> ?))" +
      (who.grants ? " AND EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id = g.principal_id" +
        " WHERE g.principal_id = ? AND g.workspace_id = workspaces.id AND g.capability = 'workspace:write' AND t.token_hash = ? AND t.revoked_at IS NULL AND t.expires_at > unixepoch())" : "") +
      " RETURNING *",
    ).bind(name, mode, directory, version, nonce, ws.id, mode, version, mode, mode, name, name, ws.id, ...(who.grants ? [who.id, who.identityTokenHash] : []));
    const after = pools === undefined ? await update.first<Workspace>() : await updateWorkspacePools(env, update, ws.id, nonce!, pools);
    if (!after) {
      const duplicate = await env.DB.prepare("SELECT id FROM workspaces WHERE name = ? AND id <> ?")
        .bind(name, ws.id).first();
      if (duplicate) throw new HttpError(422, "Workspace name already exists");
      const current = await env.DB.prepare("SELECT execution_mode, engine_version FROM workspaces WHERE id = ?").bind(ws.id).first<Workspace>();
      if (current && (mode ?? current.execution_mode) !== "local" && (version ?? current.engine_version) !== "latest") {
        throw new HttpError(422, "Remote workspace version selection is unsupported");
      }
      throw new HttpError(409, "Workspace is locked or requires state recovery");
    }
    const resource = workspaceResource(after, who, request);
    const assigned = await workspacePools(env, ws.id);
    Object.assign(resource.attributes, { "agent-pool-id": assigned[0] ?? null, "agent-pool-ids": assigned });
    return json({ data: resource });
  }
  if (path.length === 4 && path[2] === "actions" && path[3] === "recover-state" && request.method === "POST") {
    return recoverState(request, env, ws, who);
  }
  if (path.length === 4 && path[2] === "actions" && request.method === "POST" &&
      ["lock", "unlock", "force-unlock"].includes(path[3])) {
    requireCapability(who, ws.id, path[3] === "force-unlock" ? "workspace:force-unlock" : "workspace:lock");
    return lock(request, env, ws, who, path[3]);
  }
  if (path.length !== 3) throw new HttpError(404, "Not found");
  if (path[2] === "remote-state-consumers" && request.method === "PUT" && /^\/api\/(?:v1|terrapod\/v1)\//.test(new URL(request.url).pathname)) {
    if (who.grants) requireCapability(who, ws.id, "workspace:write");
    else admin(who);
    const input = await body(request);
    if (!Array.isArray(input.data) || input.data.length !== 0) throw new HttpError(422, "Remote-state consumer assignments are not supported");
    return json({ data: [] });
  }
  if (path[2] === "remote-state-consumers" && request.method === "GET" && /^\/api\/(?:v1|terrapod\/v1)\//.test(new URL(request.url).pathname)) {
    requireCapability(who, ws.id, "state:read-metadata");
    const params = new URL(request.url).searchParams;
    const filter = params.get("filter[remote-state-consumer][type]");
    if (filter !== null && filter !== "inbound" && filter !== "outbound") throw new HttpError(422, "Invalid remote-state consumer type");
    const parse = (value: string | null) => value && /^\s*[+-]?\d+\s*$/.test(value) ? Number(value) : 0;
    const requestedSize = parse(params.get("page[size]"));
    const requestedPage = parse(params.get("page[number]"));
    const size = Number.isSafeInteger(requestedSize) && requestedSize > 0 ? Math.min(requestedSize, 100) : null;
    const page = size && Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    return json({ data: [], meta: { pagination: { "current-page": page, "page-size": size ?? 1, "total-count": 0, "total-pages": size ? 0 : 1 } } });
  }
  if (path[2] === "runs" && request.method === "GET" && /^\/api\/(?:tfe\/v2|v2)\//.test(new URL(request.url).pathname)) {
    return listWorkspaceRuns(request, env, ws.id, async (workspaceID, permission) => {
      const capability = permission === "read" ? "run:read" : permission === "apply" ? "run:apply" : "run:cancel";
      requireCapability(who, workspaceID, capability);
    });
  }
  if (path[2] === "secret-versions" && request.method === "POST") {
    admin(who);
    const input = await body(request, 128 * 1024);
    const name = string(input.name, /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/, "secret name");
    const document = string(input.document, /^[\s\S]{1,49152}$/, "SOPS document");
    validateSopsDocument(document);
    const secretID = id("sec");
    await env.SECRET_DOCS.put(ws.id + "/" + secretID + ".json", document, { onlyIf: { etagDoesNotMatch: "*" } });
    await env.DB.prepare("INSERT INTO secret_versions VALUES (?, ?, ?, ?)").bind(secretID, ws.id, name, now()).run();
    return json({ data: resource("secret-versions", secretID, { name }) }, 201);
  }
  if (path[2] === "managed-runs" && request.method === "POST") {
    if (who.grants) requireCapability(who, ws.id, "run:plan");
    else admin(who);
    return admitRun(request, env, ws.id, who.id, who.identityTokenHash);
  }
  if (path[2] === "configuration-versions" && request.method === "POST") {
    if (who.run) throw new HttpError(403, "Run credentials cannot upload configuration");
    requireCapability(who, ws.id, "config:upload");
    return createConfigurationVersion(request, env, ws.id, who.id, who.identityTokenHash);
  }
  if (path[2] === "current-state-version-outputs" && request.method === "GET" && /^\/api\/(?:tfe\/v2|v2)\//.test(new URL(request.url).pathname)) {
    requireCapability(who, ws.id, "state:read-metadata");
    if (!ws.latest_version) throw new HttpError(404, "No state version");
    const sv = await version(env, ws.latest_version);
    if (sv.workspace_id !== ws.id) throw new HttpError(404, "State version not found");
    const items = (await stateOutputs(env, sv)).map(output => outputResource(sv, output, false));
    const params = new URL(request.url).searchParams;
    const requestedSize = Number(params.get("page[size]"));
    const paged = Number.isSafeInteger(requestedSize) && requestedSize > 0;
    const size = paged ? Math.min(requestedSize, 100) : Math.max(items.length, 1);
    const requestedPage = Number(params.get("page[number]"));
    const page = paged && Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    return json({ data: items.slice((page - 1) * size, page * size), meta: { pagination: {
      "current-page": page, "page-size": size, "total-count": items.length, "total-pages": paged ? Math.ceil(items.length / size) : 1,
    } } });
  }
  if (path[2] === "current-state-version" && request.method === "GET") {
    requireCapability(who, ws.id, "state:read");
    if (!ws.latest_version) throw new HttpError(404, "No state version");
    return json({ data: stateResource(request, env, await version(env, ws.latest_version)) });
  }
  if (path[2] === "state-versions" && request.method === "POST") {
    requireCapability(who, ws.id, "state:write");
    return reserve(request, env, ws, who);
  }
  if (path[2] === "state-versions" && request.method === "GET") {
    requireCapability(who, ws.id, "state:read");
    const rows = await env.DB.prepare(
      "SELECT * FROM state_versions WHERE workspace_id = ? AND committed_at IS NOT NULL AND deleted_at IS NULL ORDER BY serial DESC LIMIT 100",
    ).bind(ws.id).all<StateVersion>();
    return json({ data: rows.results.map(sv => stateResource(request, env, sv)) });
  }
  if (["vars", "tag-bindings", "effective-tag-bindings"].includes(path[2]) && request.method === "GET") {
    requireCapability(who, ws.id, "workspace:read");
    return json({ data: [] });
  }
  if (path[2] === "state-events" && request.method === "GET") {
    requireCapability(who, ws.id, "state:read");
    return env.STATE_EVENTS.getByName(ws.id).fetch("https://events/latest");
  }
  if (path[2] === "tokens" && request.method === "POST") {
    admin(who);
    const token = "wst." + crypto.randomUUID() + crypto.randomUUID();
    await env.DB.prepare("INSERT INTO workspace_tokens VALUES (?, ?, ?)")
      .bind(hash(token).toString("hex"), ws.id, id("principal")).run();
    return json({ data: { token } }, 201);
  }
  throw new HttpError(404, "Not found");
}

export async function handle(request: Request, env: ControlEnv): Promise<Response> {
  const url = new URL(request.url);
  const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/$/, "") : url.pathname;
  if (pathname === "/healthz" && request.method === "GET") return new Response("ok\n");
  // This endpoint is bound only in a qualification deployment. A
  // fresh nonce and a separate key let the fixture verify both the selected
  // origin and its pool without sending any bearer credential to Spectrum.
  const qualification = /^\/\.well-known\/terrapod-qualification\/([a-f0-9]{32})\/(apool-[a-f0-9-]{36})$/.exec(pathname);
  if (pathname.startsWith("/.well-known/terrapod-qualification/")) {
    if (!qualification || request.method !== "GET" || !/^[a-f0-9]{64}$/.test(env.QUALIFICATION_CHALLENGE_KEY ?? "")) {
      throw new HttpError(404, "Not found");
    }
    const pool = await env.DB.prepare("SELECT id, name FROM listener_pools WHERE id = ?")
      .bind(qualification[2]).first<{ id: string; name: string }>();
    if (!pool) throw new HttpError(404, "Not found");
    const signed = `terrapod-qualification:v1\n${qualification[1]}\n${pool.id}\n${pool.name}`;
    const proof = createHmac("sha256", Buffer.from(env.QUALIFICATION_CHALLENGE_KEY!, "hex")).update(signed).digest("hex");
    return Response.json({ id: pool.id, name: pool.name, proof }, { headers: { "Cache-Control": "no-store" } });
  }
  if (pathname === "/readyz" && request.method === "GET") {
    if (!env.ADMIN_TOKEN || !env.TRANSFER_TOKEN || !env.GRANT_SIGNING_KEY ||
        (env.LOCAL_STAGING !== "true" && (!env.R2_ACCOUNT_ID || !env.R2_STAGING_BUCKET ||
          !env.R2_STAGING_ACCESS_KEY_ID || !env.R2_STAGING_SECRET_ACCESS_KEY))) {
      throw new HttpError(503, "Control plane credentials are unavailable");
    }
    const checks = await Promise.all([
      env.DB.prepare("SELECT id FROM workspaces LIMIT 1").all(),
      env.STATE.head(".readiness"),
      env.STAGING.head(".readiness"),
      env.BROKER.fetch("https://broker/ready"),
      env.ARTIFACTS.head(".readiness"),
      env.SECRET_DOCS.head(".readiness"),
    ]);
    if (!checks[3].ok) throw new HttpError(503, "Key broker unavailable");
    return new Response("ready\n");
  }
  if (pathname === "/.well-known/terraform.json" && request.method === "GET") {
    const login = identityDiscovery(env);
    return Response.json({ "tfe.v2": "/api/tfe/v2/", ...(env.FIXTURE_TERRAPOD_VERSION ? { "terrapod-version": env.FIXTURE_TERRAPOD_VERSION } : {}), ...(login ? { "login.v1": login } : {}) });
  }
  const identity = await identityRoutes(request, env);
  if (identity) return identity;
  const joinPath = /^\/api\/(?:v1|terrapod\/v1)\/agent-pools\/(?:([^/]+)\/listeners\/)?join$/.exec(pathname);
  if (joinPath && request.method === "POST") return joinListener(request, env, joinPath[1]);
  const listenerDelete = /^\/api\/(?:v1|terrapod\/v1)\/listeners\/(listener-[a-f0-9-]{36})$/.exec(pathname);
  if (pathname.startsWith("/api/terrapod/v1/listeners/") && !(listenerDelete && request.method === "DELETE")) {
    return listenerRoutes(request, env, pathname);
  }
  if (pathname.startsWith("/internal/transfers/")) return transferRoutes(request, env, pathname);
  if (env.UPSTREAM_ARTIFACT_GATEWAY_ENABLED === "true" && pathname.startsWith("/internal/upstream-artifacts/")) {
    return upstreamArtifactTransferRoute(request, env, pathname);
  }
  if (env.OPERATOR_STATE_GATEWAY_ENABLED === "true" && pathname.startsWith("/internal/state-gateway/runs/")) {
    const response = await runnerGatewayRoute(request, env, {
      authenticate: (authorization, runID) => runLease(new Request("https://control/internal", { headers: { authorization } }), env, runID),
      uploadGrant: (versionID, expires) => grant(env, "upload", versionID, expires),
      baseline: async (authorization, run) => {
        if (!run.base_version) throw new HttpError(409, "Apply baseline unavailable");
        const sv = await version(env, run.base_version);
        if (sv.workspace_id !== run.workspace_id || !sv.committed_at) throw new HttpError(409, "Apply baseline unavailable");
        return download(new Request("https://control/internal/baseline", { headers: { authorization } }), env, sv);
      },
    });
    if (response) return response;
  }
  if (env.OPERATOR_STATE_GATEWAY_ENABLED === "true" && (pathname.startsWith("/internal/state-gateway/workspaces/") || pathname.startsWith("/internal/state-gateway/versions/"))) {
    const authenticate = async (authorization: string, workspaceID: string, sourceRead = false) => {
      const who = await actor(new Request("https://control/internal", { headers: { authorization } }), env);
      if (who.run || (who.id !== "bootstrap-admin" && !who.grants)) throw new HttpError(403, "Operator identity required");
      await workspace(env, who, workspaceID);
      requireCapability(who, workspaceID, "state:write");
      if (sourceRead) requireCapability(who, workspaceID, "state:read");
      return { id: who.id, tokenHash: who.identityTokenHash, administrator: who.id === "bootstrap-admin" };
    };
    const response = await operatorGatewayRoute(request, env, {
      authenticate,
      uploadGrant: (versionID, expires) => grant(env, "upload", versionID, expires),
      sourceWorkspace: async versionID => {
        const sv = await version(env, versionID);
        if (!sv.committed_at) throw new HttpError(404, "State not found");
        return sv.workspace_id;
      },
      source: async (authorization, workspaceID, versionID) => {
        const who = await authenticate(authorization, workspaceID, true);
        if (!who.administrator) {
          const allowed = await env.DB.prepare("SELECT 1 FROM identity_tokens t WHERE t.token_hash=? AND t.principal_id=?" +
            " AND t.revoked_at IS NULL AND t.expires_at>unixepoch() AND EXISTS (SELECT 1 FROM identity_grants g" +
            " WHERE g.principal_id=t.principal_id AND g.workspace_id=? AND g.capability='state:write')" +
            " AND EXISTS (SELECT 1 FROM identity_grants g WHERE g.principal_id=t.principal_id AND g.workspace_id=?" +
            " AND g.capability='state:read')").bind(who.tokenHash ?? null, who.id, workspaceID, workspaceID).first();
          if (!allowed) throw new HttpError(403, "Workspace capability required");
        }
        const sv = await version(env, versionID);
        if (sv.workspace_id !== workspaceID || !sv.committed_at) throw new HttpError(404, "State not found");
        const signed = new URL("https://control/internal/state-source");
        signed.searchParams.set("token", grant(env, "download", versionID, now() + 60));
        return download(new Request(signed), env, sv);
      },
      result: async (authorization, workspaceID, versionID) => {
        const who = await authenticate(authorization, workspaceID);
        const allowed = await env.DB.prepare("SELECT s.id FROM state_versions s JOIN workspaces w ON w.id = s.workspace_id" +
          " WHERE s.id = ? AND s.workspace_id = ? AND s.operator_principal = ? AND s.committed_at IS NOT NULL AND s.deleted_at IS NULL" +
          " AND w.deleted_at IS NULL AND w.latest_version = s.id AND (? = 1 OR EXISTS (SELECT 1 FROM identity_grants g" +
          " JOIN identity_tokens t ON t.principal_id = g.principal_id WHERE g.principal_id = ? AND g.workspace_id = w.id" +
          " AND g.capability = 'state:write' AND t.token_hash = ? AND t.revoked_at IS NULL AND t.expires_at > unixepoch()))" +
          " AND (s.operator_kind <> 'rollback' OR ? = 1 OR EXISTS (SELECT 1 FROM identity_grants g" +
          " JOIN identity_tokens t ON t.principal_id = g.principal_id WHERE g.principal_id = ? AND g.workspace_id = w.id" +
          " AND g.capability = 'state:read' AND t.token_hash = ? AND t.revoked_at IS NULL AND t.expires_at > unixepoch()))")
          .bind(versionID, workspaceID, who.id, Number(who.administrator), who.id, who.tokenHash ?? null,
            Number(who.administrator), who.id, who.tokenHash ?? null).first();
        if (!allowed) throw new HttpError(409, "State or authorization changed");
        const resultState = await version(env, versionID);
        const actorNow = await actor(new Request("https://control/internal", { headers: { authorization } }), env);
        return { data: stateResource(request, env, resultState, false, permitted(actorNow, workspaceID, "state:read")) };
      },
    });
    if (response) return response;
  }
  if (env.CONFIG_TRANSFER_URL && pathname.startsWith("/internal/configurations/")) {
    return configurationTransferRoute(request, env, pathname);
  }
  if (pathname === "/internal/runner/claim" && request.method === "POST") return claimRun(request, env);
  if (pathname.startsWith("/internal/runner/runs/")) {
    const [, runID, kind] = /^\/internal\/runner\/runs\/([^/]+)\/([^/]+)$/.exec(pathname) ?? [];
    if (!runID || !kind) throw new HttpError(404, "Not found");
    const run = await runLease(request, env, runID);
    if (kind === "assignment" && request.method === "GET" && ["planning", "applying"].includes(run.status)) {
      return Response.json(assignment(run, request.headers.get("authorization")!.slice(7), env), {
        headers: { "cache-control": "no-store" },
      });
    }
    if (kind === "liveness" && request.method === "GET") {
      const permitted = ["planning", "applying"].includes(run.status);
      return new Response(null, { status: permitted ? 204 : 409 });
    }
    if (kind === "secrets" && request.method === "GET") {
      if (run.status !== "applying") throw new HttpError(403, "Only an active apply can receive apply secrets");
      if (!run.secret_version) return new Response(null, { status: 204 });
      const object = await env.SECRET_DOCS.get(run.workspace_id + "/" + run.secret_version + ".json");
      if (!object || object.size > 48 * 1024) throw new HttpError(503, "Bound secret version unavailable");
      const response = await env.BROKER.fetch("https://broker/sops/decrypt", {
        method: "POST",
        body: JSON.stringify({ document: await object.text() }),
      });
      if (!response.ok || !response.body) throw new HttpError(503, "Bound secret resolution failed");
      const access = await env.DB.prepare(
        "INSERT INTO secret_access SELECT r.id, r.secret_version, ? FROM managed_runs r JOIN workspaces w ON w.id = r.workspace_id" +
        " WHERE r.id = ? AND r.lease_hash = ? AND r.lease_expires > ? AND r.status = 'applying'" +
        " AND w.lock_owner = 'run:' || r.id ON CONFLICT(run_id, secret_version) DO UPDATE SET accessed_at = excluded.accessed_at" +
        " RETURNING run_id",
      ).bind(now(), run.id, run.lease_hash, now()).first();
      if (!access) {
        await response.body.cancel();
        throw new HttpError(409, "Apply lease moved before secret delivery");
      }
      return new Response(response.body, { headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    if (kind === "state" && request.method === "GET") {
      if (!["applying", "planning"].includes(run.status)) throw new HttpError(403, "An active run is required");
      if (!run.base_version) return new Response(null, { status: 204 });
      const sv = await version(env, run.base_version);
      // The signed receipt is confined to this request and the captured base version.
      const internal = signedURL(url, "/download", grant(env, "download", sv.id, now() + 60));
      return download(new Request(internal), env, sv);
    }
    return runnerArtifact(request, env, run, kind);
  }
  if (env.UPSTREAM_RUNNER_ENABLED === "true") {
    const match = /^\/api\/(?:v1|terrapod\/v1)\/runs\/((?:run-)?[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\/(?:artifacts\/)?([^/]+)$/.exec(pathname);
    if (match && ["config", "state", "plan-file", "lock-file", "plan-artifacts", "plan-log", "apply-log",
      "plan-json-output", "plan-result", "apply-result", "state-diverged", "policy-bundle", "cloud-identity-tokens"].includes(match[2])) {
      const runID = match[1].startsWith("run-") ? match[1] : "run-" + match[1];
      const kind = match[2];
      if (request.method === "PUT" && ["plan-log", "apply-log", "plan-json-output"].includes(kind)) {
        const attempt = await upstreamArtifactLease(request, env, runID, kind);
        return upstreamPostResultArtifact(request, env, attempt, kind);
      }
      const attempt = await runLease(request, env, runID);
      // Empty policy and identity responses are limited to an explicit fixture
      // or an administrator-approved workspace and pool.
      if (kind === "cloud-identity-tokens" && request.method === "POST") {
        const optedIn = await privateRunnerOptedIn(env, attempt);
        if (env.UPSTREAM_CLOUD_IDENTITY_DISABLED !== "true" && !optedIn) throw new HttpError(503, "Cloud identity service unavailable");
        if (!["planning", "applying"].includes(attempt.status)) throw new HttpError(409, "An active attempt is required");
        const input = await body(request, 8192);
        if (input.discovery !== "ok" || !Array.isArray(input.providers) || input.providers.length > 100 ||
            input.providers.some(value => typeof value !== "string" || !/^[a-z0-9_-]{1,128}$/.test(value)) ||
            (!optedIn && input.providers.some(value => value !== "terraform"))) {
          throw new HttpError(403, "Cloud identity discovery is not permitted");
        }
        if (optedIn && !await privateRunnerOptedIn(env, attempt)) throw new HttpError(409, "Private runner authorization changed");
        return new Response(null, {status:204, headers:{"cache-control":"no-store"}});
      }
      if (kind === "policy-bundle" && request.method === "GET") {
        if (env.UPSTREAM_POLICY_DISABLED !== "true" && !await privateRunnerOptedIn(env, attempt)) throw new HttpError(404, "Policy bundle unavailable");
        if (attempt.status !== "planning") throw new HttpError(409, "An active plan lease is required");
        return Response.json({policy_sets:[],context:{}}, {headers:{"cache-control":"no-store"}});
      }
      if (request.method === "GET" && ["config", "state", "plan-file", "lock-file", "plan-artifacts"].includes(kind)) {
        return upstreamRunnerRead(request, env, attempt, kind);
      }
      if (request.method === "PUT" && ["plan-file", "lock-file", "plan-artifacts"].includes(kind)) {
        return upstreamRunnerWrite(request, env, attempt, kind);
      }
      if (request.method === "POST" && kind === "plan-result") return upstreamPlanResult(request, env, attempt);
      if (request.method === "POST" && kind === "apply-result") return upstreamApplyResult(request, env, attempt);
      if (request.method === "POST" && kind === "state-diverged") return upstreamStateDiverged(request, env, attempt);
    }
  }
  const match = /^\/api\/(?:tfe\/v2|v2|v1|terrapod\/v1)(?:\/(.*))?$/.exec(pathname);
  if (!match) throw new HttpError(404, "Not found");
  const path = (match[1] ?? "").split("/");
  const api = path.join("/");
  if (api === "ping" && request.method === "GET") {
    return Response.json({ app_name: "Terraform Enterprise", version: "terrapod-workers-poc" }, {
      headers: { "TFP-API-Version": "2.5" },
    });
  }
  if (path.length === 3 && path[0] === "state-versions" && path[2] === "download" && request.method === "GET") {
    return download(request, env, await version(env, path[1]));
  }
  if (pathname.startsWith("/api/tfe/v2/configuration-versions/") && path.length === 3 &&
      path[2] === "upload" && request.method === "PUT") {
    return uploadConfigurationVersion(request, env, path[1]);
  }
  if (/^\/api\/(?:tfe\/v2|v2)\/(?:plans|applies)\/[^/]+\/log$/.test(pathname) && request.method === "GET" &&
      (url.searchParams.has("token") || path[1].includes("~"))) {
    return tfeLogRoute(request, env, pathname);
  }
  const who = await actor(request, env);
  if (/^\/api\/(?:v1|terrapod\/v1)\/state-versions\/sv-[a-f0-9-]{36}\/actions\/rollback$/.test(pathname) && request.method === "POST") {
    if (env.OPERATOR_STATE_GATEWAY_ENABLED !== "true" || !env.TRANSFER_URL || !env.PUBLIC_URL) throw new HttpError(503, "State gateway unavailable");
    const sv = await version(env, path[1]);
    workspaceAllowed(who, sv.workspace_id);
    if (who.run || (who.id !== "bootstrap-admin" && !who.grants)) throw new HttpError(403, "Operator identity required");
    requireCapability(who, sv.workspace_id, "state:write");
    requireCapability(who, sv.workspace_id, "state:read");
    const target = new URL(env.TRANSFER_URL);
    const localTestGateway = env.LOCAL_STAGING === "true" && target.protocol === "http:" && target.hostname === "127.0.0.1";
    if ((!localTestGateway && target.protocol !== "https:") || target.origin === new URL(env.PUBLIC_URL).origin || target.username || target.password) throw new HttpError(503, "Invalid state gateway");
    target.pathname = pathname;
    target.search = "";
    const authorization = request.headers.get("authorization");
    if (!authorization) throw new HttpError(401, "Authentication required");
    const localFixture = Boolean(env.OPERATOR_GATEWAY);
    if (!localFixture && !env.COMPUTE) throw new HttpError(503, "State gateway unavailable");
    const forwarded = new Request(localFixture ? target : new URL(pathname, "https://compute"), {
      method: "POST", headers: { authorization, "X-Terrapod-Internal": env.TRANSFER_TOKEN }, redirect: "manual",
    });
    const response = await (env.OPERATOR_GATEWAY ?? env.COMPUTE!).fetch(forwarded);
    if (response.status >= 300 && response.status < 400) throw new HttpError(502, "Unexpected gateway redirect");
    return response;
  }
  const guardedIdentityMutation = path[0] === "workspaces" && Boolean(path[1]) &&
    ((path.length === 2 && ["PATCH", "DELETE"].includes(request.method)) ||
      (path.length === 3 && ["state-versions", "configuration-versions"].includes(path[2]) && request.method === "POST") ||
      (path.length === 4 && path[2] === "actions" && ["lock", "unlock", "force-unlock"].includes(path[3]) && request.method === "POST")) ||
    request.method === "POST" && /^\/api\/(?:tfe\/v2|v2)\/runs(?:\/run-[a-f0-9-]{36}\/actions\/(?:apply|cancel|discard))?$/.test(pathname);
  // Other mutations remain disabled until their D1 writes guard grant revocation.
  if (who.grants && !["GET", "HEAD"].includes(request.method) && !guardedIdentityMutation) {
    throw new HttpError(403, "Identity-authorized mutations are unavailable");
  }
  if (/^\/api\/(?:tfe\/v2|v2)\/(?:runs|plans|applies)(?:\/|$)/.test(pathname)) {
    return tfeRunRoutes(request, env, pathname, async (workspaceID, permission) => {
      const capability = permission === "state-read" ? "state:read" : permission === "read" ? "run:read" : permission === "plan" ? "run:plan" :
        permission === "apply" ? "run:apply" : "run:cancel";
      requireCapability(who, workspaceID, capability);
    }, who.id, who.identityTokenHash);
  }
  if (path[0] === "identities" && path.length <= 2 && request.method === "GET" &&
      /^\/api\/(?:v1|terrapod\/v1)\//.test(pathname)) {
    admin(who);
    const rows = await env.DB.prepare("SELECT id, provider, subject, email FROM identity_principals WHERE (? IS NULL OR id = ?) ORDER BY id LIMIT 100")
      .bind(path[1] ?? null, path[1] ?? null).all<{ id: string; provider: string; subject: string; email: string | null }>();
    if (path.length === 2 && !rows.results.length) throw new HttpError(404, "Identity not found");
    const result = rows.results.map(row => ({ id: row.id, provider: row.provider.split("\0")[0], subject: row.subject, email: row.email }));
    return json({ data: path.length === 2 ? result[0] : result });
  }
  if (path.length === 5 && path[0] === "identities" && path[2] === "workspaces" && path[4] === "capabilities" &&
      /^\/api\/(?:v1|terrapod\/v1)\//.test(pathname) && ["GET", "PUT"].includes(request.method)) {
    admin(who);
    const principal = await env.DB.prepare("SELECT id FROM identity_principals WHERE id = ?").bind(path[1]).first();
    if (!principal) throw new HttpError(404, "Identity not found");
    const ws = await workspace(env, who, path[3]);
    const allowed = new Set(["workspace:read", "workspace:write", "workspace:delete", "workspace:lock", "workspace:force-unlock",
      "state:read", "state:read-metadata", "state:write", "state:delete", "config:read", "config:upload", "run:read", "run:plan", "run:apply", "run:apply-destroy", "run:cancel"]);
    if (request.method === "PUT") {
      const input = await body(request);
      if (!Array.isArray(input.capabilities) || input.capabilities.length > allowed.size ||
          input.capabilities.some(value => typeof value !== "string" || !allowed.has(value)) ||
          new Set(input.capabilities).size !== input.capabilities.length) throw new HttpError(422, "Invalid workspace capabilities");
      await env.DB.batch([
        env.DB.prepare("DELETE FROM identity_grants WHERE principal_id = ? AND workspace_id = ?").bind(path[1], ws.id),
        ...input.capabilities.map(value => env.DB.prepare("INSERT INTO identity_grants VALUES (?,?,?)").bind(path[1], ws.id, value)),
        env.DB.prepare("INSERT INTO audit VALUES (?,?,?,?,?)").bind(id("audit"), ws.id, who.id, "identity.grants.updated", now()),
      ]);
    }
    const grants = await env.DB.prepare("SELECT capability FROM identity_grants WHERE principal_id = ? AND workspace_id = ? ORDER BY capability")
      .bind(path[1], ws.id).all<{ capability: string }>();
    return json({ data: { principal: path[1], workspace: ws.id, capabilities: grants.results.map(row => row.capability) } });
  }
  if (listenerDelete && request.method === "DELETE") {
    admin(who);
    return revokeListener(env, listenerDelete[1]);
  }
  const privateOptIn = /^\/api\/(?:v1|terrapod\/v1)\/workspaces\/(ws-[a-f0-9-]{36})\/private-runner-pools\/(apool-[a-f0-9-]{36})$/.exec(pathname);
  if (privateOptIn) {
    admin(who);
    const [, workspaceID, poolID] = privateOptIn;
    await workspace(env, who, workspaceID);
    if (request.method === "PUT") {
      const input = await body(request);
      if (input["no-policy"] !== true || input["no-cloud-identity"] !== true) {
        throw new HttpError(422, "Both no-policy and no-cloud-identity declarations are required");
      }
      const result = await env.DB.batch([
        env.DB.prepare("INSERT INTO workspace_private_runner_opt_ins (workspace_id,pool_id,created_at)" +
          " SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM workspace_pool_assignments WHERE workspace_id=? AND pool_id=?)" +
          " ON CONFLICT(workspace_id,pool_id) DO UPDATE SET created_at=excluded.created_at RETURNING pool_id")
          .bind(workspaceID, poolID, now(), workspaceID, poolID),
        env.DB.prepare("INSERT INTO audit SELECT ?,?,?,?,? WHERE changes()=1")
          .bind(id("audit"), workspaceID, who.id, "workspace.private_runner.enabled:" + poolID, now()),
      ]);
      if (!result[0].results.length) throw new HttpError(409, "Pool must be assigned to the workspace");
      return json({ data: { workspace: workspaceID, pool: poolID, "no-policy": true, "no-cloud-identity": true } });
    }
    if (request.method === "DELETE") {
      const result = await env.DB.batch([
        env.DB.prepare("DELETE FROM workspace_private_runner_opt_ins WHERE workspace_id=? AND pool_id=?" +
          " AND NOT EXISTS (SELECT 1 FROM managed_runs r JOIN listener_names ln ON ln.listener_id=r.lease_owner" +
          " WHERE r.workspace_id=? AND ln.pool_id=? AND r.status IN ('planning','applying') AND r.lease_expires>unixepoch())" +
          " RETURNING pool_id").bind(workspaceID, poolID, workspaceID, poolID),
        env.DB.prepare("INSERT INTO audit SELECT ?,?,?,?,? WHERE changes()=1")
          .bind(id("audit"), workspaceID, who.id, "workspace.private_runner.disabled:" + poolID, now()),
      ]);
      if (!result[0].results.length) throw new HttpError(409, "Opt-in missing or a private attempt is active");
      return new Response(null, { status: 204 });
    }
    throw new HttpError(404, "Not found");
  }
  if (/^\/api\/(?:v1|terrapod\/v1)\/agent-pools(?:\/|$)/.test(pathname)) {
    admin(who);
    return poolRoutes(request, env, pathname);
  }
  if (path[0] === "configuration-versions" && path.length === 2 && request.method === "GET") {
    const config = await getConfigurationVersion(env, path[1]);
    requireCapability(who, config.workspace_id, "config:read");
    return readConfigurationVersion(request, env, config);
  }
  if (pathname.startsWith("/api/v1/state-versions/") && path.length === 3 && path[2] === "manage" && request.method === "DELETE") {
    const sv = await version(env, path[1]);
    if (who.grants) requireCapability(who, sv.workspace_id, "state:delete");
    else admin(who);
    workspaceAllowed(who, sv.workspace_id);
    return deleteHistoricalState(env, sv.id, sv.workspace_id, who.id);
  }
  if (api === "private-listeners" && request.method === "POST") {
    admin(who);
    return registerListener(request, env);
  }
  if (/^\/api\/(?:v1|terrapod\/v1)\/deleted-workspaces(?:\/|$)/.test(pathname)) {
    admin(who);
    if (path.length === 1 && request.method === "GET") return listDeletedWorkspaces(env, request);
    if (path.length === 2 && request.method === "GET") return getDeletedWorkspace(env, path[1]);
    if (path.length === 3 && path[2] === "restore" && request.method === "POST") return restoreWorkspace(request, env, path[1], who.id);
    throw new HttpError(404, "Not found");
  }
  if (api === "compute/gateway-status" && request.method === "GET") {
    admin(who);
    if (!env.COMPUTE) throw new HttpError(404, "Hosted compute is disabled");
    return env.COMPUTE.fetch("https://compute/gateway/status");
  }
  if (api === "secrets/recipient" && request.method === "GET") {
    admin(who);
    const response = await env.BROKER.fetch("https://broker/sops/recipient");
    if (!response.ok) throw new HttpError(503, "SOPS key broker unavailable");
    return response;
  }
  if (pathname.startsWith("/api/v1/runs/") && path[1]) {
    const run = await runByID(env, path[1]);
    workspaceAllowed(who, run.workspace_id);
    if (path.length === 2 && request.method === "GET") {
      requireCapability(who, run.workspace_id, "run:read");
      return runResource(run);
    }
    if (path.length === 4 && path[2] === "actions" && request.method === "POST") {
      if (path[3] === "stop-hosted") {
        admin(who);
        if (!["cancelled", "state_diverged", "failed", "applied"].includes(run.status)) {
          throw new HttpError(409, "Cancel and fence the run before stopping hosted attempts");
        }
        if (!env.COMPUTE || !env.TRANSFER_TOKEN) throw new HttpError(503, "Hosted compute is unavailable");
        // Record intent before the external call, including ambiguous or failed stops.
        await env.DB.prepare("INSERT INTO audit VALUES (?,?,?,?,?)")
          .bind(id("audit"), run.workspace_id, who.id, "run.hosted_stop.requested:" + run.id, now()).run();
        const compute = env.COMPUTE;
        const outcomes = await Promise.allSettled(["plan", "apply"].map(async phase => {
          const stopped = await compute.fetch("https://compute/run/" + run.id + "/" + phase + "/stop", {
            method: "POST", headers: { "X-Terrapod-Internal": env.TRANSFER_TOKEN },
          });
          if (!stopped.ok) throw new Error("Hosted phase stop failed");
          const result = await stopped.json<{ stopped: boolean; destroyed: boolean }>();
          if (result.stopped !== true || typeof result.destroyed !== "boolean") throw new Error("Hosted phase stop not verified");
          return result;
        }));
        if (outcomes.some(outcome => outcome.status !== "fulfilled")) {
          throw new HttpError(503, "Hosted attempt stop was not verified");
        }
        await env.DB.prepare("INSERT INTO audit VALUES (?,?,?,?,?)")
          .bind(id("audit"), run.workspace_id, who.id, "run.hosted_stop.verified:" + run.id, now()).run();
        const [plan, apply] = outcomes.map(outcome => (outcome as PromiseFulfilledResult<{ stopped: boolean; destroyed: boolean }>).value);
        return json({ data: { id: run.id, attributes: { stopped: true, plan, apply } } });
      }
      if (who.grants) requireCapability(who, run.workspace_id, path[3] === "apply" ? "run:apply" : "run:cancel");
      else admin(who);
      return changeRun(request, env, run, path[3], who.id, who.identityTokenHash);
    }
    throw new HttpError(404, "Not found");
  }
  if (api === "account/details" && request.method === "GET") {
    return json({ data: resource("users", who.id, { username: who.id, email: null }) });
  }
  if (request.method === "GET" && "organizations/default" === api) {
    return json({ data: resource("organizations", "default", { name: "default", permissions: { "can-create-workspace": !who.workspace && !who.grants } }) });
  }
  if (api === "organizations/default/entitlement-set" && request.method === "GET") {
    return json({ data: resource("entitlement-sets", "default", { operations: true }) });
  }
  if (api === "organizations/default/projects" && ["GET", "POST"].includes(request.method)) {
    throw new HttpError(422, "Projects are not supported");
  }
  const native = /^\/api\/(?:v1|terrapod\/v1)(?:\/|$)/.test(pathname);
  const workspaceCollection = api === "organizations/default/workspaces" || (native && api === "workspaces");
  if (workspaceCollection && request.method === "POST") return createWorkspace(request, env, who);
  if (workspaceCollection && request.method === "GET") {
    if (native && url.searchParams.has("filter[engine]") && url.searchParams.get("filter[engine]") !== "terraform") {
      return json({ data: [], meta: { pagination: { "current-page": 1, "page-size": 1, "total-count": 0, "total-pages": 1 } } });
    }
    const name = "%" + (url.searchParams.get("search[name]") ?? "").slice(0, 90) + "%";
    const sizeValue = url.searchParams.get("page[size]");
    const numberValue = url.searchParams.get("page[number]");
    const requestedSize = sizeValue && /^\s*[+-]?\d+\s*$/.test(sizeValue) ? Number(sizeValue) : 0;
    const requestedNumber = numberValue && /^\s*[+-]?\d+\s*$/.test(numberValue) ? Number(numberValue) : 1;
    const size = Number.isSafeInteger(requestedSize) && requestedSize > 0 ? Math.min(requestedSize, 100) : null;
    const page = size && Number.isSafeInteger(requestedNumber) && requestedNumber > 0 ? requestedNumber : 1;
    const scope = who.workspace ?? null;
    const offset = size ? Math.min((page - 1) * size, Number.MAX_SAFE_INTEGER) : 0;
    let count: number, rows: Workspace[];
    if (who.grants) {
      const [summary, pageRows] = await env.DB.batch([
        env.DB.prepare("SELECT count(*) AS total FROM workspaces w WHERE w.deleted_at IS NULL AND w.name LIKE ? AND EXISTS (SELECT 1 FROM identity_grants g WHERE g.workspace_id = w.id AND g.principal_id = ? AND g.capability = 'workspace:read')").bind(name, who.id),
        env.DB.prepare("SELECT w.*, COALESCE((SELECT json_group_array(pool_id) FROM (SELECT pool_id FROM workspace_pool_assignments WHERE workspace_id = w.id ORDER BY priority)), '[]') AS pool_ids_json FROM workspaces w WHERE w.deleted_at IS NULL AND w.name LIKE ? AND EXISTS (SELECT 1 FROM identity_grants g WHERE g.workspace_id = w.id AND g.principal_id = ? AND g.capability = 'workspace:read') ORDER BY w.name LIMIT ? OFFSET ?").bind(name, who.id, size ?? -1, offset),
      ]);
      count = (summary.results[0] as { total: number }).total;
      rows = pageRows.results as unknown as Workspace[];
    } else {
      ({ count, rows } = await env.WORKSPACE_LISTS.getByName("workspaces").list({ name, scope, size, offset }));
    }
    return json({
      data: rows.map(ws => workspaceResource(ws, who, request)),
      meta: { pagination: {
        "current-page": page, "page-size": size ?? (count || 1), "total-count": count,
        "total-pages": size ? Math.ceil(count / size) : 1,
      } },
    });
  }
  if (path.length === 4 && path.slice(0, 3).join("/") === "organizations/default/workspaces" && request.method === "GET") {
    const ws = await workspace(env, who, path[3], "name");
    requireCapability(who, ws.id, "workspace:read");
    return json({ data: workspaceResource(ws, who, request) });
  }
  if (native && path[0] === "workspaces" && path.length === 2 && request.method === "GET" && !/^ws-[a-f0-9-]{36}$/.test(path[1])) {
    const ws = await workspace(env, who, path[1], "name");
    if (!permitted(who, ws.id, "workspace:read")) throw new HttpError(404, "Workspace not found");
    return json({ data: workspaceResource(ws, who, request) });
  }
  if (path[0] === "workspaces" && path[1]) return workspaceRoutes(request, env, who, path);
  if (!native && path[0] === "state-version-outputs" && path.length === 2 && request.method === "GET") {
    let outputID: string;
    try { outputID = decodeURIComponent(path[1]); } catch { throw new HttpError(404, "State version output not found"); }
    const match = /^wsout-([a-f0-9-]{36}):([^/\s]+)$/.exec(outputID);
    if (!match) throw new HttpError(404, "State version output not found");
    const sv = await version(env, `sv-${match[1]}`);
    if (who.run) throw new HttpError(403, "Workspace capability required");
    requireCapability(who, sv.workspace_id, "state:read");
    const output = (await stateOutputs(env, sv)).find(item => item.name === match[2]);
    if (!output) throw new HttpError(404, "State version output not found");
    return json({ data: outputResource(sv, output, true) });
  }
  if (path[0] === "state-versions" && path.length === 2 && request.method === "GET") {
    const sv = await version(env, path[1]);
    requireCapability(who, sv.workspace_id, "state:read");
    return json({ data: stateResource(request, env, sv) });
  }
  throw new HttpError(404, "Not found");
}

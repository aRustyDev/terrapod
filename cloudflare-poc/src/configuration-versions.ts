import { createHmac } from "node:crypto";
import { body, equalSecret, HttpError, json, now, record } from "./http";

interface ConfigurationEnv {
  DB: D1Database;
  ARTIFACTS: R2Bucket;
  GRANT_SIGNING_KEY: string;
  PUBLIC_URL?: string;
  CONFIG_TRANSFER_URL?: string;
}

export interface ConfigurationVersion {
  id: string;
  workspace_id: string;
  actor: string;
  identity_token_hash?: string | null;
  source: string;
  status: "pending" | "uploaded";
  auto_queue_runs: number;
  speculative: number;
  grant_expires: number;
  object_key: string | null;
  size: number | null;
  created_at: number;
}

const capabilityTTL = 25 * 60 * 60;

export function configurationCapability(env: ConfigurationEnv, id: string, expiry: number): string {
  if (env.GRANT_SIGNING_KEY.length < 32) throw new Error("Grant signer is not configured");
  const signature = createHmac("sha256", env.GRANT_SIGNING_KEY)
    .update(["configuration-upload", id, expiry].join("\n")).digest("base64url");
  return expiry + "." + signature;
}

function resource(request: Request, env: ConfigurationEnv, item: ConfigurationVersion, includeGrant: boolean) {
  const path = "/api/tfe/v2/configuration-versions/" + item.id + "/upload";
  const upload = new URL(path, env.CONFIG_TRANSFER_URL ?? env.PUBLIC_URL ?? request.url);
  if (includeGrant) upload.searchParams.set("token", configurationCapability(env, item.id, item.grant_expires));
  return { id: item.id, type: "configuration-versions", attributes: {
    source: item.source, status: item.status, "auto-queue-runs": Boolean(item.auto_queue_runs),
    speculative: Boolean(item.speculative), "upload-url": upload.href,
    "created-at": new Date(item.created_at * 1000).toISOString(),
  }, relationships: { workspace: { data: { id: item.workspace_id, type: "workspaces" } } },
  links: { self: "/api/tfe/v2/configuration-versions/" + item.id } };
}

/** Caller must check config:upload on the workspace. */
export async function createConfigurationVersion(request: Request, env: ConfigurationEnv,
  workspaceID: string, actorID: string, identityTokenHash?: string): Promise<Response> {
  const input = record(record((await body(request)).data).attributes ?? {});
  const autoQueue = input["auto-queue-runs"] ?? true;
  const speculative = input.speculative ?? false;
  const source = input.source ?? "tfe-api";
  if (typeof autoQueue !== "boolean" || typeof speculative !== "boolean" ||
      typeof source !== "string" || !source || source.length > 128) {
    throw new HttpError(422, "Invalid configuration version attributes");
  }
  const created = now();
  const id = "cv-" + crypto.randomUUID();
  const identity = actorID.startsWith("usr-");
  const row = identity ? await env.DB.prepare(
    "INSERT INTO configuration_versions (id,workspace_id,actor,source,status,auto_queue_runs,speculative,grant_expires,created_at,identity_token_hash)" +
    " SELECT ?, w.id, ?, ?, 'pending', ?, ?, ?, ?, ? FROM workspaces w WHERE w.id = ? AND w.deleted_at IS NULL" +
    " AND EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id = g.principal_id" +
    " WHERE g.principal_id = ? AND g.workspace_id = w.id AND g.capability = 'config:upload' AND t.token_hash = ?" +
    " AND t.revoked_at IS NULL AND t.expires_at > unixepoch()) RETURNING *",
  ).bind(id, actorID, source, Number(autoQueue), Number(speculative), created + capabilityTTL, created,
    identityTokenHash ?? null, workspaceID, actorID, identityTokenHash ?? null).first<ConfigurationVersion>() : await env.DB.prepare(
    "INSERT INTO configuration_versions (id, workspace_id, actor, source, status, auto_queue_runs, speculative, grant_expires, created_at)" +
    " SELECT ?,w.id,?,?,'pending',?,?,?,? FROM workspaces w WHERE w.id = ? AND w.deleted_at IS NULL RETURNING *",
  ).bind(id, actorID, source, Number(autoQueue), Number(speculative), created + capabilityTTL, created, workspaceID)
    .first<ConfigurationVersion>();
  if (!row) throw new HttpError(409, "Configuration reservation authorization changed");
  return json({ data: resource(request, env, row, true) }, 201);
}

export async function getConfigurationVersion(env: ConfigurationEnv, id: string): Promise<ConfigurationVersion> {
  const row = await env.DB.prepare("SELECT cv.* FROM configuration_versions cv JOIN workspaces w ON w.id = cv.workspace_id WHERE cv.id = ? AND w.deleted_at IS NULL").bind(id).first<ConfigurationVersion>();
  if (!row) throw new HttpError(404, "Configuration version not found");
  return row;
}

/** Caller must check config:read on item.workspace_id. */
export function readConfigurationVersion(request: Request, env: ConfigurationEnv, item: ConfigurationVersion): Response {
  return json({ data: resource(request, env, item, false) });
}

/** Raw uploads require the one-use signed URL issued during reservation. */
export async function uploadConfigurationVersion(request: Request, env: ConfigurationEnv, id: string): Promise<Response> {
  const item = await getConfigurationVersion(env, id);
  const token = new URL(request.url).searchParams.get("token") ?? "";
  if (item.grant_expires <= now() || !equalSecret(token, configurationCapability(env, item.id, item.grant_expires))) {
    throw new HttpError(403, "Invalid or expired configuration upload grant");
  }
  if (item.status !== "pending") throw new HttpError(409, "Configuration already uploaded");
  if (!request.body || request.headers.get("content-length") === "0") throw new HttpError(422, "Upload data is required");
  const key = "configurations/" + item.workspace_id + "/" + item.id + "/" + crypto.randomUUID();
  const stored = await env.ARTIFACTS.put(key, request.body, { httpMetadata: { contentType: "application/x-tar" },
    onlyIf: { etagDoesNotMatch: "*" } });
  if (!stored) throw new Error("Configuration object collision");
  if (stored.size === 0) {
    await env.ARTIFACTS.delete(key);
    throw new HttpError(422, "Upload data is required");
  }
  const updated = await env.DB.prepare(
    "UPDATE configuration_versions SET status = 'uploaded', object_key = ?, size = ?, uploaded_at = ?" +
    " WHERE id = ? AND status = 'pending' AND grant_expires > unixepoch()" +
    " AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id = configuration_versions.workspace_id AND w.deleted_at IS NULL)" +
    (item.actor.startsWith("usr-") ? " AND EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id = g.principal_id" +
      " WHERE g.principal_id = configuration_versions.actor AND g.workspace_id = configuration_versions.workspace_id" +
      " AND g.capability = 'config:upload' AND t.token_hash = configuration_versions.identity_token_hash" +
      " AND t.revoked_at IS NULL AND t.expires_at > unixepoch())" : "") + " RETURNING id",
  ).bind(key, stored.size, now(), id).first();
  if (!updated) {
    await env.ARTIFACTS.delete(key);
    throw new HttpError(409, "Configuration already uploaded or grant expired");
  }
  return new Response(null, { status: 200 });
}

import { AwsClient } from "aws4fetch";
import { configurationCapability, getConfigurationVersion } from "./configuration-versions";
import { encryptedSize } from "./envelope";
import { body, equalSecret, HttpError, integer, now, requireBearer, string } from "./http";
import type { ControlEnv } from "./control";

const limit = 256 * 1024 * 1024;
const idPattern = /^(cv|upl)-[a-f0-9-]{36}$/;
interface Transfer { id: string; configuration_id: string; staging_key: string; wrapped_key: string; expires_at: number }

async function transfer(env: ControlEnv, version: string, id: string): Promise<Transfer> {
  if (!idPattern.test(id) || !id.startsWith("upl-")) throw new HttpError(404, "Transfer not found");
  const row = await env.DB.prepare("SELECT * FROM configuration_transfers WHERE id = ? AND configuration_id = ?")
    .bind(id, version).first<Transfer>();
  if (!row) throw new HttpError(404, "Transfer not found");
  return row;
}

async function uploadURL(request: Request, env: ControlEnv, row: Transfer): Promise<string> {
  if (env.LOCAL_STAGING === "true") {
    return new URL(`/internal/configurations/${row.configuration_id}/stage/${row.id}`, (env.FIXTURE_HTTP_TRANSFERS === "true" ? env.TRANSFER_URL : undefined) ?? env.PUBLIC_URL ?? request.url).href;
  }
  if (!env.R2_ACCOUNT_ID || !env.R2_STAGING_BUCKET || !env.R2_STAGING_ACCESS_KEY_ID || !env.R2_STAGING_SECRET_ACCESS_KEY) {
    throw new HttpError(503, "Staging signer unavailable");
  }
  const signer = new AwsClient({ accessKeyId: env.R2_STAGING_ACCESS_KEY_ID, secretAccessKey: env.R2_STAGING_SECRET_ACCESS_KEY,
    sessionToken: env.R2_STAGING_SESSION_TOKEN,
    service: "s3", region: "auto" });
  const url = new URL(`https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${env.R2_STAGING_BUCKET}/${row.staging_key}`);
  url.searchParams.set("X-Amz-Expires", String(row.expires_at - now()));
  return (await signer.sign(url.href, { method: "PUT", headers: { "content-type": "application/octet-stream", "if-none-match": "*" },
    aws: { signQuery: true, allHeaders: true } })).url;
}

// This internal interface is reached only by the trusted transfer service.
// It stays unregistered until the Spectrum path has passed its hosted gate.
export async function configurationTransferRoute(request: Request, env: ControlEnv, pathname: string): Promise<Response> {
  requireBearer(request, env.TRANSFER_TOKEN);
  const match = /^\/internal\/configurations\/(cv-[a-f0-9-]{36})\/(start|stage|commit)(?:\/(upl-[a-f0-9-]{36}))?$/.exec(pathname);
  if (!match || !idPattern.test(match[1])) throw new HttpError(404, "Transfer not found");
  const [, version, action, transferID] = match;
  const item = await getConfigurationVersion(env, version);
  if (action === "start" && request.method === "POST" && !transferID) {
    const input = await body(request);
    if (item.grant_expires <= now() || typeof input.token !== "string" ||
        !equalSecret(input.token, configurationCapability(env, item.id, item.grant_expires))) throw new HttpError(403, "Invalid configuration upload grant");
    const id = "upl-" + crypto.randomUUID();
    const expires = Math.min(now() + 900, item.grant_expires);
    const wrap = await env.BROKER.fetch("https://broker/wrap", { method: "POST", body: JSON.stringify({ context: id }) });
    if (!wrap.ok) throw new HttpError(503, "Key broker unavailable");
    const material = await wrap.json<{ key: string; wrapped?: string }>();
    if (!material.key || !material.wrapped) throw new HttpError(503, "Key broker unavailable");
    const key = `configuration-staging/${item.workspace_id}/${item.id}/${id}.tps`;
    const inserted = await env.DB.prepare(
      "INSERT INTO configuration_transfers (id,configuration_id,staging_key,wrapped_key,expires_at)" +
      " SELECT ?,cv.id,?,?,? FROM configuration_versions cv JOIN workspaces w ON w.id = cv.workspace_id" +
      " WHERE cv.id = ? AND cv.status = 'pending' AND cv.grant_expires > unixepoch() AND w.deleted_at IS NULL" +
      " AND (cv.actor NOT LIKE 'usr-%' OR EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id=g.principal_id" +
      " WHERE g.principal_id=cv.actor AND g.workspace_id=cv.workspace_id AND g.capability='config:upload'" +
      " AND t.token_hash=cv.identity_token_hash AND t.revoked_at IS NULL AND t.expires_at > unixepoch())) RETURNING id",
    ).bind(id, key, material.wrapped, expires, version).first();
    if (!inserted) throw new HttpError(409, "Configuration authorization or status changed");
    const row = { id, configuration_id: version, staging_key: key, wrapped_key: material.wrapped, expires_at: expires };
    return Response.json({ transferId: id, key: material.key, uploadURL: await uploadURL(request, env, row),
      local: env.LOCAL_STAGING === "true", maxBytes: limit });
  }
  if (!transferID) throw new HttpError(404, "Transfer not found");
  const row = await transfer(env, version, transferID);
  if (action === "stage" && request.method === "PUT" && env.LOCAL_STAGING === "true") {
    if (row.expires_at <= now() || !request.body) throw new HttpError(403, "Expired transfer");
    const object = await env.STAGING.put(row.staging_key, request.body, { onlyIf: { etagDoesNotMatch: "*" } });
    if (!object) throw new HttpError(409, "Staging object already exists");
    if (object.size > encryptedSize(limit)) { await env.STAGING.delete(row.staging_key); throw new HttpError(413, "Configuration exceeds limit"); }
    return new Response(null, { status: 200, headers: { etag: object.httpEtag } });
  }
  if (action === "commit" && request.method === "POST") {
    const input = await body(request);
    const size = integer(input.size, 1, limit, "configuration size");
    const sha256 = string(input.sha256, /^[a-f0-9]{64}$/, "configuration digest");
    const etag = string(input.etag, /^"[^"\r\n]{1,128}"$/, "staging ETag");
    const current = await env.DB.prepare("SELECT status,encryption_transfer_id,size,object_key FROM configuration_versions WHERE id = ?")
      .bind(version).first<{ status: string; encryption_transfer_id: string | null; size: number | null; object_key: string | null }>();
    if (current?.status === "uploaded" && current.encryption_transfer_id === row.id) {
      const existing = current.object_key ? await env.ARTIFACTS.head(current.object_key) : null;
      if (current.size === size && existing?.customMetadata?.sha256 === sha256) return new Response(null, { status: 200 });
      throw new HttpError(409, "Configuration retry content changed");
    }
    if (current?.status !== "pending" || row.expires_at <= now()) throw new HttpError(409, "Configuration authorization or status changed");
    const object = await env.STAGING.get(row.staging_key);
    if (!object) throw new HttpError(409, "Staged configuration missing");
    if (object.size !== encryptedSize(size) || object.httpEtag !== etag) { await object.body.cancel(); throw new HttpError(422, "Staged configuration receipt mismatch"); }
    const key = `configurations/${item.workspace_id}/${version}/${row.id}.tps`;
    const stored = await env.ARTIFACTS.put(key, object.body, { onlyIf: { etagDoesNotMatch: "*" }, customMetadata: { sha256 } });
    if (!stored) {
      const existing = await env.ARTIFACTS.head(key);
      if (existing?.size !== object.size || existing.customMetadata?.sha256 !== sha256) throw new HttpError(409, "Configuration object conflict");
    }
    const updated = await env.DB.prepare(
      "UPDATE configuration_versions SET status='uploaded',object_key=?,size=?,uploaded_at=?,encryption_transfer_id=?" +
      " WHERE id=? AND status='pending' AND grant_expires > unixepoch()" +
      " AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id=configuration_versions.workspace_id AND w.deleted_at IS NULL)" +
      " AND EXISTS (SELECT 1 FROM configuration_transfers ct WHERE ct.id=? AND ct.expires_at > unixepoch())" +
      " AND (actor NOT LIKE 'usr-%' OR EXISTS (SELECT 1 FROM identity_grants g JOIN identity_tokens t ON t.principal_id=g.principal_id" +
      " WHERE g.principal_id=configuration_versions.actor AND g.workspace_id=configuration_versions.workspace_id AND g.capability='config:upload'" +
      " AND t.token_hash=configuration_versions.identity_token_hash AND t.revoked_at IS NULL AND t.expires_at > unixepoch())) RETURNING id",
    ).bind(key, size, now(), row.id, version, row.id).first();
    if (!updated) {
      const winner = await env.DB.prepare("SELECT encryption_transfer_id,size,object_key FROM configuration_versions WHERE id=? AND status='uploaded'")
        .bind(version).first<{ encryption_transfer_id: string; size: number; object_key: string }>();
      if (winner?.encryption_transfer_id === row.id) {
        const existing = await env.ARTIFACTS.head(winner.object_key);
        if (winner.size === size && existing?.customMetadata?.sha256 === sha256) return new Response(null, { status: 200 });
        throw new HttpError(409, "Configuration retry content changed");
      }
      await env.ARTIFACTS.delete(key);
      throw new HttpError(409, "Configuration authorization or status changed");
    }
    try {
      await env.STAGING.delete(row.staging_key);
      await env.DB.prepare("UPDATE configuration_transfers SET cleaned_at=? WHERE id=?").bind(now(), row.id).run();
    } catch { /* Expired staging is removed by reconciliation. */ }
    return new Response(null, { status: 200 });
  }
  throw new HttpError(404, "Transfer not found");
}

export async function reapConfigurationTransfers(env: ControlEnv): Promise<void> {
  const rows = await env.DB.prepare("SELECT id,staging_key FROM configuration_transfers WHERE cleaned_at IS NULL AND expires_at <= unixepoch() ORDER BY expires_at LIMIT 50")
    .all<{ id: string; staging_key: string }>();
  for (const row of rows.results) {
    await env.STAGING.delete(row.staging_key);
    await env.DB.prepare("UPDATE configuration_transfers SET cleaned_at=? WHERE id=? AND cleaned_at IS NULL").bind(now(), row.id).run();
  }
}

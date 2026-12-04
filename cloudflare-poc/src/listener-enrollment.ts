import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, randomBytes, X509Certificate } from "node:crypto";
import { body, HttpError, integer, json, now, record, string } from "./http";
import type { ControlEnv } from "./control";

interface EnrollmentEnv extends ControlEnv { LISTENER_CA: Fetcher }
interface Pool { id: string; name: string; namespace: string; created_at: number }
interface Signed { certificate: string; private_key: string; ca_certificate: string }
interface Issued extends Signed { fingerprint: string; publicKey: string; expires: number }

const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const namespacePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const poolPattern = /^apool-[a-f0-9-]{36}$/;

export const activeListener = " EXISTS (SELECT 1 FROM private_listeners l WHERE l.id = ? AND l.revoked = 0 AND" +
  " ((l.fingerprint = ? AND l.expires_at > unixepoch()) OR EXISTS (SELECT 1 FROM listener_certificates c" +
  " WHERE c.listener_id = l.id AND c.fingerprint = ? AND c.expires_at > unixepoch())))";

function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function resource(pool: Pool) {
  return { id: pool.id, type: "agent-pools", attributes: { name: pool.name, namespace: pool.namespace,
    "created-at": new Date(pool.created_at * 1000).toISOString() } };
}
async function poolByID(env: ControlEnv, id: string): Promise<Pool> {
  if (!poolPattern.test(id)) throw new HttpError(404, "Agent pool not found");
  const pool = await env.DB.prepare("SELECT * FROM listener_pools WHERE id = ?").bind(id).first<Pool>();
  if (!pool) throw new HttpError(404, "Agent pool not found");
  return pool;
}
async function issue(env: EnrollmentEnv, name: string, pool: Pool): Promise<Issued> {
  if (!env.LISTENER_CA) throw new HttpError(503, "Listener signing service unavailable");
  const response = await env.LISTENER_CA.fetch("https://listener-ca/issue", {
    method: "POST", body: JSON.stringify({ name, pool: pool.name }),
  });
  if (!response.ok) throw new HttpError(503, "Listener signing service unavailable");
  const signed = await response.json<Signed>();
  try {
    const cert = new X509Certificate(signed.certificate);
    const ca = new X509Certificate(signed.ca_certificate);
    const key = createPrivateKey(signed.private_key);
    const publicKey = cert.publicKey.export({ format: "der", type: "spki" }).toString("base64");
    const keyPublic = createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64");
    const expires = Math.floor(Date.parse(cert.validTo) / 1000);
    if (cert.publicKey.asymmetricKeyType !== "ed25519" || publicKey !== keyPublic || !ca.ca ||
        !cert.checkIssued(ca) || !cert.verify(ca.publicKey) || Date.parse(cert.validFrom) > Date.now() || expires <= now()) throw new Error();
    return { ...signed, publicKey, expires, fingerprint: createHash("sha256").update(cert.raw).digest("hex") };
  } catch { throw new HttpError(503, "Listener signing service returned invalid credentials"); }
}
function credential(signed: Issued) {
  return { certificate: signed.certificate, private_key: signed.private_key,
    ca_certificate: signed.ca_certificate, cert_header_mode: "fingerprint" };
}

// The caller must authenticate and authorize pool administration before dispatch.
export async function poolRoutes(request: Request, env: ControlEnv, path: string): Promise<Response> {
  const parts = path.replace(/^\/api\/(?:v1|terrapod\/v1)\//, "").split("/");
  if (parts[0] !== "agent-pools") throw new HttpError(404, "Not found");
  if (parts.length === 1 && request.method === "GET") {
    const result = await env.DB.prepare("SELECT * FROM listener_pools ORDER BY name").all<Pool>();
    return json({ data: result.results.map(resource) });
  }
  if (parts.length === 1 && request.method === "POST") {
    const attrs = record(record((await body(request)).data).attributes);
    const name = string(attrs.name, namePattern, "pool name");
    const namespace = string(attrs.namespace ?? "default", namespacePattern, "pool namespace");
    const configureOnly = attrs["configure-only"] ?? false;
    if (typeof configureOnly !== "boolean" || (configureOnly && env.ANSIBLE_CONFIGURE_ENABLED !== "true")) {
      throw new HttpError(422, "Configure-only pools require Ansible configure");
    }
    const id = "apool-" + crypto.randomUUID();
    const insert = env.DB.prepare("INSERT INTO listener_pools VALUES (?, ?, ?, ?) ON CONFLICT(name) DO NOTHING RETURNING *")
      .bind(id, name, namespace, now());
    const pool = configureOnly ? (await env.DB.batch<Pool>([insert,
      env.DB.prepare("INSERT INTO configure_listener_pools SELECT id FROM listener_pools WHERE id=?").bind(id),
    ]))[0].results[0] : await insert.first<Pool>();
    if (!pool) throw new HttpError(409, "Pool already exists");
    return json({ data: resource(pool) }, 201);
  }
  const pool = await poolByID(env, parts[1]);
  if (parts.length === 2 && request.method === "GET") return json({ data: resource(pool) });
  if (parts.length === 3 && parts[2] === "tokens" && request.method === "POST") {
    const attrs = record(record((await body(request)).data).attributes);
    const maxUses = attrs["max-uses"] === null ? null : integer(attrs["max-uses"] ?? 2, 1, 100000, "maximum uses");
    const raw = "at-" + randomBytes(32).toString("base64url");
    const id = "at-" + crypto.randomUUID();
    const expires = now() + 3600;
    await env.DB.prepare("INSERT INTO listener_join_tokens (id, token_hash, pool_id, expires_at, max_uses) VALUES (?, ?, ?, ?, ?)")
      .bind(id, digest(raw), pool.id, expires, maxUses).run();
    return json({ data: { id, type: "agent-pool-tokens", attributes: { token: raw, "max-uses": maxUses,
      "expires-at": new Date(expires * 1000).toISOString() } } }, 201);
  }
  if (parts.length === 4 && parts[2] === "tokens" && request.method === "DELETE") {
    const result = await env.DB.prepare("UPDATE listener_join_tokens SET revoked = 1 WHERE id = ? AND pool_id = ? RETURNING id")
      .bind(parts[3], pool.id).first();
    if (!result) throw new HttpError(404, "Token not found");
    return new Response(null, { status: 204 });
  }
  throw new HttpError(404, "Not found");
}

export async function joinListener(request: Request, env: ControlEnv, poolID?: string): Promise<Response> {
  const input = await body(request, 8192);
  const token = string(input.join_token, /^at-[A-Za-z0-9_-]{43}$/, "join token");
  const name = string(input.name, namePattern, "listener name");
  const tokenHash = digest(token);
  const tokenRow = await env.DB.prepare("SELECT pool_id FROM listener_join_tokens WHERE token_hash = ? AND revoked = 0" +
    " AND (expires_at IS NULL OR expires_at > unixepoch()) AND (max_uses IS NULL OR use_count < max_uses)")
    .bind(tokenHash).first<{ pool_id: string }>();
  if (!tokenRow) throw new HttpError(401, "Invalid or expired join token");
  if (poolID && tokenRow.pool_id !== poolID) throw new HttpError(403, "Token does not belong to this pool");
  const pool = await poolByID(env, tokenRow.pool_id);
  const existing = await env.DB.prepare("SELECT pool_id, listener_id FROM listener_names WHERE name = ?")
    .bind(name).first<{ pool_id: string; listener_id: string }>();
  if (existing && existing.pool_id !== pool.id) throw new HttpError(409, "Listener name belongs to another pool");
  const id = existing?.listener_id ?? "listener-" + crypto.randomUUID();
  const signed = await issue(env as EnrollmentEnv, name, pool);
  const join = crypto.randomUUID();
  try {
    const result = await env.DB.batch([
      env.DB.prepare("UPDATE listener_join_tokens SET use_count = use_count + 1, last_join = ? WHERE token_hash = ? AND pool_id = ?" +
        " AND revoked = 0 AND (expires_at IS NULL OR expires_at > unixepoch())" +
        " AND (max_uses IS NULL OR use_count < max_uses)" +
        " AND NOT EXISTS (SELECT 1 FROM listener_names WHERE name = ? AND (pool_id <> ? OR listener_id <> ?)) RETURNING id")
        .bind(join, tokenHash, pool.id, name, pool.id, id),
      env.DB.prepare("INSERT INTO private_listeners (id, namespace, fingerprint, public_key, expires_at)" +
        " SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM listener_join_tokens WHERE token_hash = ? AND last_join = ?)" +
        " ON CONFLICT(id) DO UPDATE SET fingerprint = excluded.fingerprint, public_key = excluded.public_key," +
        " expires_at = excluded.expires_at, revoked = 0")
        .bind(id, pool.namespace, signed.fingerprint, signed.publicKey, signed.expires, tokenHash, join),
      env.DB.prepare("INSERT INTO listener_names (name, pool_id, listener_id)" +
        " SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM listener_join_tokens WHERE token_hash = ? AND last_join = ?)" +
        " ON CONFLICT(name) DO UPDATE SET listener_id = excluded.listener_id WHERE listener_names.pool_id = excluded.pool_id AND listener_names.listener_id = excluded.listener_id")
        .bind(name, pool.id, id, tokenHash, join),
      // A fresh join replaces the identity; it must not resurrect certificates
      // that belonged to a revoked or previously joined incarnation.
      env.DB.prepare("DELETE FROM listener_certificates WHERE listener_id = ? AND EXISTS" +
        " (SELECT 1 FROM listener_join_tokens WHERE token_hash = ? AND last_join = ?)")
        .bind(id,tokenHash,join),
      env.DB.prepare("INSERT INTO listener_certificates SELECT ?, ?, ?, ? WHERE EXISTS" +
        " (SELECT 1 FROM listener_join_tokens WHERE token_hash = ? AND last_join = ?)")
        .bind(signed.fingerprint, id, signed.publicKey, signed.expires, tokenHash, join),
    ]);
    if (!result[0].results.length) throw new HttpError(401, "Invalid or expired join token");
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(409, "Listener registration changed concurrently");
  }
  return json({ data: { listener_id: id.slice("listener-".length), pool_id: pool.id.slice("apool-".length), ...credential(signed) } }, 201);
}

export async function revokeListener(env: ControlEnv, listenerID: string): Promise<Response> {
  // Revoke the identity and all its outstanding capabilities in one D1 batch.
  // An apply may already have reached a provider, so it must diverge rather
  // than return to the queue or release the workspace for another apply.
  const [result] = await env.DB.batch([
    env.DB.prepare("UPDATE private_listeners SET revoked = 1 WHERE id = ? RETURNING id").bind(listenerID),
    env.DB.prepare("UPDATE managed_runs SET status = CASE WHEN status = 'applying' THEN 'state_diverged' ELSE 'failed' END," +
      " lease_hash=NULL, lease_expires=NULL, lease_nonce=NULL, updated_at=unixepoch()" +
      " WHERE lease_owner=? AND status IN ('planning','applying') AND EXISTS" +
      " (SELECT 1 FROM private_listeners WHERE id=? AND revoked=1)").bind(listenerID,listenerID),
    env.DB.prepare("UPDATE run_attempts SET artifact_token_hash=NULL, artifact_token_expires=NULL WHERE owner=?" +
      " AND EXISTS (SELECT 1 FROM private_listeners WHERE id=? AND revoked=1)").bind(listenerID,listenerID),
    env.DB.prepare("UPDATE configure_runs SET status='failed', updated_at=unixepoch()" +
      " WHERE listener_id=? AND status='running'").bind(listenerID),
  ]);
  if (!result.results.length) throw new HttpError(404, "Listener not found");
  return new Response(null, { status: 204 });
}

interface RenewalReceipt { listener_id:string; old_fingerprint:string; new_fingerprint:string; context:string; wrapped_key:string; encrypted_credentials:string; expires_at:number }
// One atomic bounded delete only removes rows that can no longer be replayed.
// A concurrent rotation or revocation can only make another row eligible.
export async function reapListenerRenewalReceipts(env: Pick<ControlEnv,"DB">, limit = 100): Promise<number> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error("Invalid renewal receipt cleanup limit");
  const removed=await env.DB.prepare("DELETE FROM listener_renewal_receipts WHERE rowid IN (SELECT r.rowid FROM listener_renewal_receipts r" +
    " WHERE NOT EXISTS (SELECT 1 FROM private_listeners l JOIN listener_certificates old ON old.listener_id=l.id" +
    " AND old.fingerprint=r.old_fingerprint WHERE l.id=r.listener_id AND l.revoked=0 AND l.fingerprint=r.new_fingerprint" +
    " AND l.expires_at>unixepoch() AND old.expires_at>unixepoch() AND r.expires_at>unixepoch()) ORDER BY r.expires_at LIMIT ?) RETURNING listener_id")
    .bind(limit).all();
  return removed.results.length;
}
async function currentRenewalReceipt(env: ControlEnv, listenerID: string, oldFingerprint: string): Promise<RenewalReceipt | null> {
  return env.DB.prepare("SELECT r.* FROM listener_renewal_receipts r JOIN private_listeners l ON l.id=r.listener_id" +
    " JOIN listener_certificates old ON old.listener_id=l.id AND old.fingerprint=r.old_fingerprint" +
    " WHERE r.listener_id=? AND r.old_fingerprint=? AND l.revoked=0 AND l.fingerprint=r.new_fingerprint" +
    " AND l.expires_at>unixepoch() AND old.expires_at>unixepoch() AND r.expires_at>unixepoch()")
    .bind(listenerID,oldFingerprint).first<RenewalReceipt>();
}
function receiptAAD(r: Pick<RenewalReceipt,"listener_id"|"old_fingerprint"|"new_fingerprint"|"context">): Buffer {
  return Buffer.from([r.context,r.listener_id,r.old_fingerprint,r.new_fingerprint].join(":"));
}
async function renewalReceiptResponse(env: ControlEnv, receipt: RenewalReceipt): Promise<Response> {
  if (!env.BROKER) throw new HttpError(503,"Listener renewal key broker unavailable");
  const response=await env.BROKER.fetch("https://broker/unwrap",{method:"POST",body:JSON.stringify({context:receipt.context,wrapped:receipt.wrapped_key})});
  if (!response.ok) throw new HttpError(503,"Listener renewal key broker unavailable");
  const material=await response.json<{key:string}>();
  try {
    const key=Buffer.from(material.key,"base64url"), bytes=Buffer.from(receipt.encrypted_credentials,"base64url");
    if(key.length!==32 || bytes.length<29) throw new Error();
    const cipher=createDecipheriv("aes-256-gcm",key,bytes.subarray(0,12));
    cipher.setAAD(receiptAAD(receipt));cipher.setAuthTag(bytes.subarray(-16));
    const payload=JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12,-16)),cipher.final()]).toString());
    if (!await currentRenewalReceipt(env,receipt.listener_id,receipt.old_fingerprint)) throw new HttpError(409,"Listener renewal is no longer current");
    return json({data:payload});
  } catch(error) { if(error instanceof HttpError) throw error; throw new HttpError(503,"Listener renewal receipt unavailable"); }
}

export async function renewListener(env: ControlEnv, listenerID: string, oldFingerprint: string): Promise<Response> {
  const prior=await currentRenewalReceipt(env,listenerID,oldFingerprint);
  if(prior) return renewalReceiptResponse(env,prior);
  if (!env.BROKER) throw new HttpError(503,"Listener renewal key broker unavailable");
  const row = await env.DB.prepare("SELECT p.* FROM listener_names n JOIN listener_pools p ON p.id = n.pool_id" +
    " WHERE n.listener_id = ?").bind(listenerID).first<Pool & { name: string }>();
  if (!row) throw new HttpError(404, "Listener not found");
  const listenerName = await env.DB.prepare("SELECT name FROM listener_names WHERE listener_id = ?")
    .bind(listenerID).first<{ name: string }>();
  if (!listenerName) throw new HttpError(404, "Listener not found");
  const signed = await issue(env as EnrollmentEnv, listenerName.name, row);
  const context="upl-"+crypto.randomUUID();
  const wrappedResponse=await env.BROKER.fetch("https://broker/wrap",{method:"POST",body:JSON.stringify({context})});
  if(!wrappedResponse.ok) throw new HttpError(503,"Listener renewal key broker unavailable");
  const material=await wrappedResponse.json<{key:string;wrapped:string}>(), key=Buffer.from(material.key??"","base64url");
  if(key.length!==32 || !material.wrapped) throw new HttpError(503,"Listener renewal key broker unavailable");
  const nonce=randomBytes(12), receipt={listener_id:listenerID,old_fingerprint:oldFingerprint,new_fingerprint:signed.fingerprint,context};
  const cipher=createCipheriv("aes-256-gcm",key,nonce);cipher.setAAD(receiptAAD(receipt));
  const encrypted=Buffer.concat([nonce,cipher.update(Buffer.from(JSON.stringify(credential(signed)))),cipher.final(),cipher.getAuthTag()]).toString("base64url");
  await env.DB.batch([
    env.DB.prepare("INSERT INTO listener_renewal_receipts SELECT ?,?,?,?,?,?,? WHERE EXISTS" +
      " (SELECT 1 FROM listener_certificates c JOIN private_listeners l ON l.id=c.listener_id" +
      " WHERE c.listener_id=? AND c.fingerprint=? AND l.fingerprint=c.fingerprint AND c.expires_at>unixepoch() AND l.revoked=0)" +
      " ON CONFLICT(listener_id,old_fingerprint) DO NOTHING")
      .bind(listenerID,oldFingerprint,signed.fingerprint,context,material.wrapped,encrypted,signed.expires,listenerID,oldFingerprint),
    env.DB.prepare("INSERT INTO listener_certificates SELECT ?,?,?,? WHERE EXISTS" +
      " (SELECT 1 FROM listener_renewal_receipts WHERE listener_id=? AND old_fingerprint=? AND context=?)")
      .bind(signed.fingerprint,listenerID,signed.publicKey,signed.expires,listenerID,oldFingerprint,context),
    env.DB.prepare("UPDATE private_listeners SET fingerprint = ?, public_key = ?, expires_at = ? WHERE id = ?" +
      " AND fingerprint = ? AND EXISTS (SELECT 1 FROM listener_renewal_receipts WHERE listener_id=? AND old_fingerprint=? AND context=?)")
      .bind(signed.fingerprint, signed.publicKey, signed.expires, listenerID, oldFingerprint, listenerID,oldFingerprint,context),
  ]);
  const winner=await currentRenewalReceipt(env,listenerID,oldFingerprint);
  if(!winner) throw new HttpError(409,"Listener certificate is no longer current");
  return renewalReceiptResponse(env,winner);
}

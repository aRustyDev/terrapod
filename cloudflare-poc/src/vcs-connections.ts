import { body, HttpError, json, record } from "./http";
import {
  parseRepository,
  type VcsConnection,
  type VcsSecrets,
} from "./vcs-providers";
type Row = Record<string, any>;
const encoder = new TextEncoder();
const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function keyFor(secret: string) {
  if (!secret || secret.length < 32)
    throw new HttpError(503, "VCS fixture key is not configured");
  return crypto.subtle.importKey(
    "raw",
    await crypto.subtle.digest("SHA-256", encoder.encode(secret)),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
}
async function seal(value: string, key: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return (
    b64(iv) +
    "." +
    b64(
      new Uint8Array(
        await crypto.subtle.encrypt(
          { name: "AES-GCM", iv },
          await keyFor(key),
          encoder.encode(value),
        ),
      ),
    )
  );
}
async function unseal(value: string, key: string) {
  const [iv, cipher] = value.split(".");
  return new TextDecoder().decode(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: unb64(iv) },
      await keyFor(key),
      unb64(cipher),
    ),
  );
}
function connection(r: Row): VcsConnection {
  return {
    id: r.id,
    provider: r.provider,
    name: r.name,
    server_url: r.server_url,
    status: r.status,
    github_app_id: r.github_app_id,
    github_installation_id: r.github_installation_id,
    allowed_repositories: JSON.parse(r.allowed_repositories),
  };
}
export async function getActiveConnection(
  db: D1Database,
  id: string,
  key: string,
): Promise<{ connection: VcsConnection; secrets: VcsSecrets } | null> {
  const r = await db
    .prepare("SELECT * FROM vcs_connections WHERE id=? AND status='active'")
    .bind(id)
    .first<Row>();
  if (!r) return null;
  return {
    connection: connection(r),
    secrets: {
      credential: await unseal(r.credential_encrypted, key),
      webhookSecret: r.webhook_secret_encrypted
        ? await unseal(r.webhook_secret_encrypted, key)
        : "",
    },
  };
}
function resource(r: Row) {
  const a: Row = {
    name: r.name,
    provider: r.provider,
    "server-url": r.server_url,
    status: r.status,
    "has-token": !!r.credential_encrypted,
    "created-at": r.created_at,
    "updated-at": r.updated_at,
    "owner-email": r.owner_email,
    labels: JSON.parse(r.labels),
    "allowed-repositories": JSON.parse(r.allowed_repositories),
  };
  if (r.provider === "github")
    Object.assign(a, {
      "github-app-id": r.github_app_id,
      "github-installation-id": r.github_installation_id,
      "github-account-login": r.github_account_login,
      "github-account-type": r.github_account_type,
      "has-webhook-secret": !!r.webhook_secret_encrypted,
    });
  return {
    id: r.id,
    type: "vcs-connections",
    attributes: a,
    relationships: {
      organization: { data: { id: "default", type: "organizations" } },
    },
  };
}
function validate(a: Row, creating: boolean, old?: Row) {
  const p = old?.provider ?? a.provider ?? "github";
  if (p !== "github" && p !== "gitlab")
    throw new HttpError(422, "Unsupported provider");
  if (old && a.provider !== undefined && a.provider !== p)
    throw new HttpError(422, "provider is immutable");
  if (
    (creating || a.name !== undefined) &&
    (typeof a.name !== "string" || !a.name.trim())
  )
    throw new HttpError(422, "Connection name is required");
  if (a.status !== undefined && !["active", "disabled"].includes(a.status))
    throw new HttpError(422, "Invalid status");
  if (
    creating &&
    p === "github" &&
    (!Number.isSafeInteger(a["github-app-id"]) ||
      a["github-app-id"] <= 0 ||
      !Number.isSafeInteger(a["github-installation-id"]) ||
      a["github-installation-id"] <= 0 ||
      typeof a["private-key"] !== "string" ||
      !a["private-key"])
  )
    throw new HttpError(422, "GitHub App credentials are required");
  if (creating && p === "gitlab" && (typeof a.token !== "string" || !a.token))
    throw new HttpError(422, "GitLab token is required");
  for (const k of [
    "server-url",
    "owner-email",
    "github-account-login",
    "github-account-type",
    "private-key",
    "token",
    "webhook-secret",
  ])
    if (a[k] !== undefined && typeof a[k] !== "string")
      throw new HttpError(422, "Invalid " + k);
  if (a["server-url"]) {
    try {
      const u = new URL(a["server-url"]);
      if (
        u.protocol !== "https:" ||
        u.username ||
        u.password ||
        u.pathname !== "/" ||
        u.search ||
        u.hash
      )
        throw new Error();
    } catch {
      throw new HttpError(422, "Invalid server-url origin");
    }
  }
  for (const k of ["github-app-id", "github-installation-id"])
    if (a[k] !== undefined && (!Number.isSafeInteger(a[k]) || a[k] <= 0))
      throw new HttpError(422, "Invalid " + k);
  if (
    a.labels !== undefined &&
    (typeof a.labels !== "object" ||
      a.labels === null ||
      Array.isArray(a.labels) ||
      Object.entries(a.labels).some(([k, v]) => !k || typeof v !== "string"))
  )
    throw new HttpError(422, "Invalid labels");
  if (a["allowed-repositories"] !== undefined) {
    if (
      !Array.isArray(a["allowed-repositories"]) ||
      a["allowed-repositories"].some(
        (v: unknown) => typeof v !== "string" || !v.trim(),
      )
    )
      throw new HttpError(422, "Invalid allowed-repositories");
    for (const v of a["allowed-repositories"])
      if (!/^[A-Za-z0-9_.*?/-]+$/.test(v) || v.includes(".."))
        throw new HttpError(422, "Invalid allowed-repositories");
  }
  return p;
}
export async function handleVcsConnections(
  request: Request,
  db: D1Database,
  key: string,
  id?: string,
): Promise<Response> {
  if (request.method === "GET") {
    if (id) {
      const r = await db
        .prepare("SELECT * FROM vcs_connections WHERE id=?")
        .bind(id)
        .first<Row>();
      if (!r) throw new HttpError(404, "VCS connection not found");
      return json({ data: resource(r) });
    }
    const rows = await db
      .prepare("SELECT * FROM vcs_connections ORDER BY created_at,id")
      .all<Row>();
    return json({ data: rows.results.map(resource) });
  }
  if (request.method === "DELETE" && id) {
    const r = await db
      .prepare("DELETE FROM vcs_connections WHERE id=?")
      .bind(id)
      .run();
    if (!r.meta.changes) throw new HttpError(404, "VCS connection not found");
    return new Response(null, { status: 204 });
  }
  if (request.method !== "POST" && request.method !== "PATCH")
    throw new HttpError(405, "Method not allowed");
  if ((request.method === "POST" && id) || (request.method === "PATCH" && !id))
    throw new HttpError(405, "Method not allowed");
  const data = record((await body(request)).data);
  const a = record(data.attributes);
  const old = id
    ? await db
        .prepare("SELECT * FROM vcs_connections WHERE id=?")
        .bind(id)
        .first<Row>()
    : null;
  if (id && !old) throw new HttpError(404, "VCS connection not found");
  const p = validate(a, !old, old ?? undefined);
  const t = new Date().toISOString();
  const r: Row = old
    ? { ...old }
    : {
        id: "vcs-" + crypto.randomUUID(),
        provider: p,
        name: "",
        server_url: "",
        status: "active",
        github_app_id: 0,
        github_installation_id: 0,
        github_account_login: "",
        github_account_type: "",
        owner_email: "",
        labels: "{}",
        allowed_repositories: "[]",
        credential_encrypted: "",
        webhook_secret_encrypted: null,
        created_at: t,
      };
  for (const [attr, col] of Object.entries({
    name: "name",
    "server-url": "server_url",
    status: "status",
    "github-app-id": "github_app_id",
    "github-installation-id": "github_installation_id",
    "github-account-login": "github_account_login",
    "github-account-type": "github_account_type",
    "owner-email": "owner_email",
  }))
    if (a[attr] !== undefined) r[col] = a[attr];
  if (a.labels !== undefined) r.labels = JSON.stringify(a.labels);
  if (a["allowed-repositories"] !== undefined)
    r.allowed_repositories = JSON.stringify(a["allowed-repositories"]);
  const credential = a[p === "github" ? "private-key" : "token"];
  if (typeof credential === "string" && credential)
    r.credential_encrypted = await seal(credential, key);
  if (a["webhook-secret"] !== undefined) {
    const secret = a["webhook-secret"] as string;
    r.webhook_secret_encrypted = secret.trim()
      ? await seal(secret.trim(), key)
      : null;
  }
  r.updated_at = t;
  const cols = [
    "id",
    "provider",
    "name",
    "server_url",
    "status",
    "github_app_id",
    "github_installation_id",
    "github_account_login",
    "github_account_type",
    "owner_email",
    "labels",
    "allowed_repositories",
    "credential_encrypted",
    "webhook_secret_encrypted",
    "created_at",
    "updated_at",
  ];
  try {
    await db
      .prepare(
        `INSERT INTO vcs_connections (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")}) ON CONFLICT(id) DO UPDATE SET ${cols
          .slice(1)
          .map((c) => c + "=excluded." + c)
          .join(",")}`,
      )
      .bind(...cols.map((c) => r[c]))
      .run();
  } catch (e) {
    if (String(e).includes("UNIQUE"))
      throw new HttpError(422, "GitHub installation is already connected");
    throw e;
  }
  return json({ data: resource(r) }, old ? 200 : 201);
}

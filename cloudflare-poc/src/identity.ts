import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { equalSecret, hash, HttpError, now } from "./http";

interface OidcProvider {
  name: string;
  type: "oidc";
  issuer: string;
  client_id: string;
  client_secret: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}

interface SamlProvider {
  name: string;
  type: "saml";
  entity_id: string;
  idp_entity_id: string;
  sso_url: string;
  x509cert: string;
}

type IdentityProvider = OidcProvider | SamlProvider;

export interface IdentityEnv {
  DB: D1Database;
  PUBLIC_URL?: string;
  AUTH_PROVIDERS?: string;
  SAML_HELPER?: Fetcher;
  UI_BROWSER_ENABLED?: string;
}

interface Transaction {
  state_hash: string;
  browser_hash: string;
  client_id: string;
  redirect_uri: string;
  client_state: string;
  challenge: string;
  provider: string | null;
  nonce: string | null;
  verifier: string | null;
  saml_request_id: string | null;
  expires_at: number;
}

const cookieName = "__Host-terrapod-login";
const browserCookieName = "__Host-terrapod-ui-login";
const random = () => randomBytes(32).toString("base64url");
const digest = (value: string) => hash(value).toString("hex");
const challenge = (value: string) => createHash("sha256").update(value).digest("base64url");

function providers(env: IdentityEnv): IdentityProvider[] {
  if (!env.AUTH_PROVIDERS) return [];
  let data: unknown;
  try { data = JSON.parse(env.AUTH_PROVIDERS); } catch { throw new HttpError(503, "Identity configuration unavailable"); }
  if (!Array.isArray(data)) throw new HttpError(503, "Identity configuration unavailable");
  return data.map(item => {
    if (!item || typeof item !== "object" || typeof item.name !== "string" ||
        !/^[a-zA-Z0-9_-]{1,64}$/.test(item.name)) throw new HttpError(503, "Identity configuration unavailable");
    if (item.type === "oidc" && (typeof item.client_id !== "string" || !item.client_id || typeof item.client_secret !== "string")) {
      throw new HttpError(503, "Identity configuration unavailable");
    }
    if (item.type === "saml" && (!env.SAML_HELPER || typeof item.entity_id !== "string" || !item.entity_id ||
        typeof item.idp_entity_id !== "string" || !item.idp_entity_id || typeof item.x509cert !== "string" || !item.x509cert)) {
      throw new HttpError(503, "Identity configuration unavailable");
    }
    if (item.type !== "oidc" && item.type !== "saml") throw new HttpError(503, "Identity configuration unavailable");
    for (const key of item.type === "oidc" ? ["issuer", "authorization_endpoint", "token_endpoint", "jwks_uri"] : ["sso_url"]) {
      let url: URL;
      try { url = new URL(item[key]); } catch { throw new HttpError(503, "Identity configuration unavailable"); }
      if (url.protocol !== "https:" || url.username || url.password || url.hash) {
        throw new HttpError(503, "Identity configuration unavailable");
      }
    }
    return item as IdentityProvider;
  });
}

export function identityDiscovery(env: IdentityEnv): object | null {
  if (!providers(env).length) return null;
  return { client: "terraform-cli", grant_types: ["authz_code"], authz: "/oauth/authorize", token: "/oauth/token", ports: [10000, 10010] };
}

function origin(env: IdentityEnv): string {
  try {
    const value = new URL(env.PUBLIC_URL ?? "");
    if (value.protocol === "https:" && value.origin === env.PUBLIC_URL) return value.origin;
  } catch { /* invalid operator configuration */ }
  throw new HttpError(503, "Public identity origin unavailable");
}

function cliRedirect(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
      Number(url.port) >= 10000 && Number(url.port) <= 10010 && !url.username && !url.password && !url.hash;
  } catch { return false; }
}

function browserCookie(request: Request, name: string): string {
  const value = (request.headers.get("cookie") ?? "").split(";").map(part => part.trim())
    .find(part => part.startsWith(name + "="))?.slice(name.length + 1) ?? "";
  if (!/^[a-zA-Z0-9_-]{43}$/.test(value)) throw new HttpError(400, "Login session unavailable");
  return value;
}

function redirect(url: string, cookie?: string, name = cookieName): Response {
  const headers = new Headers({ location: url, "cache-control": "no-store", "referrer-policy": "no-referrer" });
  if (cookie) headers.set("set-cookie", `${name}=${cookie}; Secure; HttpOnly; SameSite=None; Path=/; Max-Age=600`);
  return new Response(null, { status: 302, headers });
}

async function limitedText(stream: ReadableStream<Uint8Array> | null, limit: number): Promise<string> {
  if (!stream) throw new HttpError(400, "Missing request body");
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let result = "", size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > limit) throw new HttpError(413, "Request body too large");
      result += decoder.decode(next.value, { stream: true });
    }
    return result + decoder.decode();
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function transaction(env: IdentityEnv, state: string, request: Request): Promise<Transaction> {
  if (!/^[a-zA-Z0-9_-]{43}$/.test(state)) throw new HttpError(400, "Invalid login state");
  const row = await identityStorage("state", () => env.DB.prepare("SELECT * FROM identity_cli_transactions WHERE state_hash = ? AND expires_at > ?")
    .bind(digest(state), now()).first<Transaction>());
  if (!row) throw new HttpError(400, "Invalid or expired login state");
  const browser = browserCookie(request, row.client_id === "browser" ? browserCookieName : cookieName);
  if (!equalSecret(row.browser_hash, digest(browser))) throw new HttpError(400, "Invalid or expired login state");
  return row;
}

// Failure categories deliberately contain no IdP response, assertion, code,
// token or database message. They make a hosted callback failure diagnosable.
export async function identityStorage<T>(stage: "state" | "principal" | "code" | "assertion", operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch { throw new HttpError(503, "Identity " + stage + " storage unavailable"); }
}

export async function exchangeOIDCToken(endpoint: string, fields: URLSearchParams,
  fetcher: typeof fetch = fetch): Promise<Response> {
  let response: Response;
  try {
    // "manual" is supported before the Workers fetch_redirect_error flag.
    // Never follow a redirect carrying the authorization code or secret.
    response = await fetcher(endpoint, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: fields });
  } catch (error) {
    // Never expose the exception message: it can contain a URL or credential.
    // Only a fixed, non-sensitive runtime class is returned for diagnosis.
    const kind = error instanceof TypeError ? "type-error" :
      error instanceof Error && error.name === "AbortError" ? "aborted" :
      error instanceof Error && error.name === "TimeoutError" ? "timeout" : "other";
    throw new HttpError(503, "Identity token exchange unavailable (" + kind + ")");
  }
  if (response.status >= 300 && response.status < 400) throw new HttpError(401, "Identity provider rejected login");
  return response;
}

async function authorizeIdentity(env: IdentityEnv, existing: Transaction, providerIdentity: string, subject: string, email: unknown): Promise<Response> {
  if (!subject || subject.length > 255) throw new HttpError(401, "Identity subject unavailable");
  const principal = "usr-" + digest(providerIdentity + "\0" + subject);
  await identityStorage("principal", () => env.DB.prepare("INSERT INTO identity_principals (id,provider,subject,email) VALUES (?,?,?,?) ON CONFLICT(provider,subject) DO UPDATE SET email=excluded.email")
    .bind(principal, providerIdentity, subject, typeof email === "string" && email.length <= 320 ? email : null).run());
  const authorization = random();
  await identityStorage("code", () => env.DB.prepare("INSERT INTO identity_cli_codes VALUES (?,?,?,?,?,?)")
    .bind(digest(authorization), principal, existing.client_id, existing.redirect_uri, existing.challenge, now() + 300).run());
  const result = new URL(existing.redirect_uri);
  result.searchParams.set("code", authorization);
  result.searchParams.set("state", existing.client_state);
  return redirect(result.href);
}

async function samlHelper(env: IdentityEnv, operation: string, payload: object): Promise<Record<string, unknown>> {
  if (!env.SAML_HELPER) throw new HttpError(503, "SAML helper unavailable");
  let response: Response;
  try {
    response = await env.SAML_HELPER.fetch("https://saml-helper/" + operation, { method: "POST", body: JSON.stringify(payload),
      headers: { "content-type": "application/json" } });
  } catch { throw new HttpError(503, "SAML helper connection unavailable"); }
  if (!response.ok) throw new HttpError(401, "SAML request rejected");
  try { return JSON.parse(await limitedText(response.body, 256 * 1024)); }
  catch { throw new HttpError(503, "SAML helper response invalid"); }
}

export async function identityActor(request: Request, env: IdentityEnv): Promise<{ id: string } | null> {
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer cli.")) return null;
  const raw = header.slice(7);
  if (!/^cli\.[a-zA-Z0-9_-]{43}$/.test(raw)) throw new HttpError(401, "Authentication required");
  const row = await env.DB.prepare("SELECT principal_id FROM identity_tokens WHERE token_hash = ? AND expires_at > ? AND revoked_at IS NULL")
    .bind(digest(raw), now()).first<{ principal_id: string }>();
  if (!row) throw new HttpError(401, "Authentication required");
  return { id: row.principal_id };
}

export async function identityRoutes(request: Request, env: IdentityEnv): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/terrapod\/v1\//, "/api/v1/");
  const browserEnabled = env.UI_BROWSER_ENABLED === "true";
  if (browserEnabled && path === "/api/v1/auth/providers" && request.method === "GET") {
    return Response.json({ providers: providers(env).filter(item => item.type === "oidc").map(({ name, type }) => ({ name, type })) }, { headers: { "cache-control": "no-store" } });
  }
  if (browserEnabled && path === "/api/v1/auth/authorize" && request.method === "GET") {
    const target = url.searchParams.get("redirect_uri") ?? "", state = url.searchParams.get("state") ?? "", pkce = url.searchParams.get("code_challenge") ?? "";
    const provider = providers(env).find(item => item.name === url.searchParams.get("provider") && item.type === "oidc");
    if (!provider || target !== origin(env) + "/auth/callback" || !state || state.length > 2048 ||
        url.searchParams.get("response_type") !== "code" || url.searchParams.get("code_challenge_method") !== "S256" ||
        !/^[a-zA-Z0-9_-]{43}$/.test(pkce)) throw new HttpError(400, "Invalid OAuth request");
    const key = random(), browser = random();
    await env.DB.prepare("INSERT INTO identity_cli_transactions (state_hash,browser_hash,client_id,redirect_uri,client_state,challenge,expires_at) VALUES (?,?,?,?,?,?,?)")
      .bind(digest(key), digest(browser), "browser", target, state, pkce, now() + 600).run();
    const start = new URL("/api/v1/auth/cli-sso-redirect", url);
    start.search = new URLSearchParams({ provider: provider.name, cli_state: key }).toString();
    const response = await identityRoutes(new Request(start, { headers: { cookie: browserCookieName + "=" + browser } }), env);
    if (!response) throw new HttpError(503, "Identity authorization unavailable");
    return redirect(response.headers.get("location")!, browser, browserCookieName);
  }
  if (browserEnabled && path === "/api/v1/auth/session" && request.method === "GET") {
    const actor = await identityActor(request, env);
    if (!actor) throw new HttpError(401, "Authentication required");
    const token = (request.headers.get("authorization") ?? "").slice(7);
    const row = await env.DB.prepare("SELECT expires_at FROM identity_tokens WHERE token_hash = ? AND principal_id = ? AND revoked_at IS NULL AND expires_at > ?")
      .bind(digest(token), actor.id, now()).first<{ expires_at: number }>();
    if (!row) throw new HttpError(401, "Authentication required");
    return Response.json({ authenticated: true, ttl_seconds: Math.max(0, row.expires_at - now()) }, { headers: { "cache-control": "no-store" } });
  }
  if (path === "/oauth/authorize" && request.method === "GET") {
    if (!identityDiscovery(env)) throw new HttpError(503, "No identity provider configured");
    const client = url.searchParams.get("client_id") ?? "";
    const target = url.searchParams.get("redirect_uri") ?? "";
    const state = url.searchParams.get("state") ?? "";
    const pkce = url.searchParams.get("code_challenge") ?? "";
    if (client !== "terraform-cli" || !cliRedirect(target) || state.length > 2048 ||
        url.searchParams.get("response_type") !== "code" || url.searchParams.get("code_challenge_method") !== "S256" ||
        !/^[a-zA-Z0-9_-]{43}$/.test(pkce)) throw new HttpError(400, "Invalid OAuth request");
    const key = random(), browser = random();
    await env.DB.prepare("INSERT INTO identity_cli_transactions (state_hash,browser_hash,client_id,redirect_uri,client_state,challenge,expires_at) VALUES (?,?,?,?,?,?,?)")
      .bind(digest(key), digest(browser), client, target, state, pkce, now() + 600).run();
    return redirect("/login?cli_state=" + encodeURIComponent(key), browser);
  }
  if (path === "/login" && request.method === "GET") {
    const state = url.searchParams.get("cli_state") ?? "";
    const existing = await transaction(env, state, request);
    if (existing.client_id !== "terraform-cli") throw new HttpError(400, "Invalid login state");
    const links = providers(env).map(provider => `<li><a href="/api/v1/auth/cli-sso-redirect?provider=${encodeURIComponent(provider.name)}&amp;cli_state=${encodeURIComponent(state)}">${provider.name}</a></li>`).join("");
    return new Response(`<!doctype html><html><head><title>Sign in</title></head><body><h1>Sign in</h1><ul>${links}</ul></body></html>`, {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'; base-uri 'none'; form-action 'none'" },
    });
  }
  if (path === "/api/v1/auth/cli-sso-redirect" && request.method === "GET") {
    const state = url.searchParams.get("cli_state") ?? "";
    const existing = await transaction(env, state, request);
    const provider = providers(env).find(item => item.name === url.searchParams.get("provider") &&
      (existing.client_id !== "browser" || item.type === "oidc"));
    if (!provider || existing.provider) throw new HttpError(400, "Invalid identity provider or login state");
    const replacement = random(), nonce = random(), verifier = random();
    let samlStart: Record<string, unknown> | undefined;
    if (provider.type === "saml") {
      samlStart = await samlHelper(env, "start", { provider, acs_url: origin(env) + "/api/v1/auth/saml/acs", state: replacement });
      if (typeof samlStart.request_id !== "string" || !samlStart.request_id || samlStart.request_id.length > 512 ||
          typeof samlStart.location !== "string" || new URL(samlStart.location).origin !== new URL(provider.sso_url).origin) {
        throw new HttpError(503, "Invalid SAML authorization request");
      }
    }
    const changed = await env.DB.prepare("UPDATE identity_cli_transactions SET state_hash = ?, provider = ?, nonce = ?, verifier = ?, saml_request_id = ? WHERE state_hash = ? AND provider IS NULL AND expires_at > ? RETURNING state_hash")
      .bind(digest(replacement), provider.name, nonce, verifier, samlStart?.request_id ?? null, existing.state_hash, now()).first();
    if (!changed) throw new HttpError(400, "Login state already used");
    if (provider.type === "saml") return redirect(samlStart!.location as string);
    const auth = new URL(provider.authorization_endpoint);
    auth.search = new URLSearchParams({ client_id: provider.client_id, response_type: "code", scope: "openid email profile", redirect_uri: origin(env) + "/api/v1/auth/callback", state: replacement, nonce, code_challenge: challenge(verifier), code_challenge_method: "S256" }).toString();
    return redirect(auth.href);
  }
  if (path === "/api/v1/auth/callback" && request.method === "GET") {
    const state = url.searchParams.get("state") ?? "";
    const existing = await transaction(env, state, request);
    const provider = providers(env).find(item => item.name === existing.provider &&
      (existing.client_id !== "browser" || item.type === "oidc"));
    const code = url.searchParams.get("code") ?? "";
    if (!provider || provider.type !== "oidc" || !existing.nonce || !existing.verifier || !code || code.length > 8192) throw new HttpError(400, "Invalid identity response");
    const taken = await identityStorage("state", () => env.DB.prepare("DELETE FROM identity_cli_transactions WHERE state_hash = ? AND expires_at > ? RETURNING state_hash")
      .bind(existing.state_hash, now()).first());
    if (!taken) throw new HttpError(400, "Login state already used");
    const tokenResponse = await exchangeOIDCToken(provider.token_endpoint,
      new URLSearchParams({ grant_type: "authorization_code", code, client_id: provider.client_id, client_secret: provider.client_secret, redirect_uri: origin(env) + "/api/v1/auth/callback", code_verifier: existing.verifier }));
    if (!tokenResponse.ok) throw new HttpError(401, "Identity provider rejected login");
    let token: { id_token?: string };
    try { token = JSON.parse(await limitedText(tokenResponse.body, 64 * 1024)); }
    catch { throw new HttpError(401, "Invalid identity provider response"); }
    if (!token.id_token) throw new HttpError(401, "Identity provider omitted ID token");
    let claims;
    try {
      ({ payload: claims } = await jwtVerify(token.id_token, createRemoteJWKSet(new URL(provider.jwks_uri)), {
        issuer: provider.issuer, audience: provider.client_id, algorithms: ["RS256", "ES256"], requiredClaims: ["sub", "exp", "iat", "iss", "aud", "nonce"],
      }));
    } catch { throw new HttpError(401, "Identity token validation failed"); }
    if (claims.nonce !== existing.nonce || typeof claims.sub !== "string" || !claims.sub || claims.sub.length > 255 ||
        (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== provider.client_id)) throw new HttpError(401, "Identity token validation failed");
    return authorizeIdentity(env, existing, provider.name + "\0" + provider.issuer, claims.sub, claims.email);
  }
  if (path === "/api/v1/auth/saml/acs" && request.method === "POST") {
    const form = new URLSearchParams(await limitedText(request.body, 2 * 1024 * 1024));
    if (form.getAll("RelayState").length !== 1 || form.getAll("SAMLResponse").length !== 1) throw new HttpError(400, "Invalid SAML response");
    const state = form.get("RelayState") ?? "", response = form.get("SAMLResponse") ?? "";
    const existing = await transaction(env, state, request);
    const provider = providers(env).find(item => item.name === existing.provider);
    if (existing.client_id !== "terraform-cli" || !provider || provider.type !== "saml" || !existing.saml_request_id || !response) throw new HttpError(400, "Invalid SAML response");
    const taken = await identityStorage("state", () => env.DB.prepare("DELETE FROM identity_cli_transactions WHERE state_hash = ? AND expires_at > ? RETURNING state_hash")
      .bind(existing.state_hash, now()).first());
    if (!taken) throw new HttpError(400, "Login state already used");
    const result = await samlHelper(env, "validate", { provider, acs_url: origin(env) + "/api/v1/auth/saml/acs", state,
      response, request_id: existing.saml_request_id });
    if (typeof result.subject !== "string" || typeof result.assertion_id !== "string" || !result.assertion_id || result.assertion_id.length > 1024 ||
        (result.expires_at !== null && (typeof result.expires_at !== "number" || !Number.isFinite(result.expires_at)))) {
      throw new HttpError(401, "Invalid SAML identity");
    }
    const assertionID = result.assertion_id;
    const providerIdentity = provider.name + "\0" + provider.idp_entity_id;
    const expiry = Math.max(now() + 300, typeof result.expires_at === "number" ? Math.ceil(result.expires_at) : now() + 3600);
    const inserted = await identityStorage("assertion", () => env.DB.prepare("INSERT INTO identity_saml_assertions VALUES (?,?,?) ON CONFLICT DO NOTHING RETURNING assertion_hash")
      .bind(providerIdentity, digest(assertionID), expiry).first());
    if (!inserted) throw new HttpError(401, "SAML assertion already used");
    return authorizeIdentity(env, existing, providerIdentity, result.subject, result.email);
  }
  if ((path === "/oauth/token" || (browserEnabled && path === "/api/v1/auth/token")) && request.method === "POST") {
    const browserToken = path !== "/oauth/token";
    if (Number(request.headers.get("content-length")) > 8192) throw new HttpError(413, "Token request too large");
    const text = await limitedText(request.body, 8192);
    const form = new URLSearchParams(text);
    if (["grant_type", "code", "code_verifier", ...(browserToken ? [] : ["client_id", "redirect_uri"])].some(key => form.getAll(key).length !== 1)) {
      throw new HttpError(400, "Invalid token request");
    }
    const code = form.get("code") ?? "", verifier = form.get("code_verifier") ?? "";
    if (form.get("grant_type") !== "authorization_code" || !/^[a-zA-Z0-9_-]{43}$/.test(code) ||
        !/^[a-zA-Z0-9._~-]{43,128}$/.test(verifier)) throw new HttpError(400, "Invalid token request");
    const client = browserToken ? "browser" : "terraform-cli";
    if (!browserToken && form.get("client_id") !== client) throw new HttpError(401, "Invalid or expired authorization code");
    const target = browserToken ? origin(env) + "/auth/callback" : form.get("redirect_uri");
    const row = await env.DB.prepare("DELETE FROM identity_cli_codes WHERE code_hash = ? AND client_id = ? AND redirect_uri = ? AND expires_at > ? RETURNING principal_id, challenge")
      .bind(digest(code), client, target, now()).first<{ principal_id: string; challenge: string }>();
    if (!row || !equalSecret(row.challenge, challenge(verifier))) throw new HttpError(401, "Invalid or expired authorization code");
    const raw = "cli." + random();
    await env.DB.prepare("INSERT INTO identity_tokens (token_hash,principal_id,expires_at) VALUES (?,?,?)")
      .bind(digest(raw), row.principal_id, now() + 12 * 3600).run();
    if (browserToken) {
      const principal = await env.DB.prepare("SELECT email FROM identity_principals WHERE id = ?").bind(row.principal_id).first<{ email: string | null }>();
      return Response.json({ session_token: raw, email: principal?.email ?? "", roles: [], expires_at: new Date((now() + 12 * 3600) * 1000).toISOString() }, { headers: { "cache-control": "no-store" } });
    }
    return Response.json({ access_token: raw, token_type: "bearer" }, { headers: { "cache-control": "no-store" } });
  }
  return null;
}

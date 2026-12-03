import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

let pool, db, base;
const provider = { name: "fixture", type: "oidc", issuer: "https://idp.example/realm", client_id: "client",
  client_secret: "fixture-secret", authorization_endpoint: "https://idp.example/auth",
  token_endpoint: "https://idp.example/token", jwks_uri: "https://idp.example/jwks" };
const saml = { name: "samlfixture", type: "saml", entity_id: "https://terrapod.example/entity", idp_entity_id: "https://idp.example/entity",
  sso_url: "https://idp.example/sso", x509cert: "test-cert" };
const verifier = "a".repeat(64);
const pkce = createHash("sha256").update(verifier).digest("base64url");
const digest = value => createHash("sha256").update(value).digest("hex");

before(async () => {
  const script = await build({ stdin: { contents: `import { identityRoutes, identityActor } from './src/identity.ts';
    export default { async fetch(request, env) {
      try {
        if (new URL(request.url).pathname === '/actor') return Response.json(await identityActor(request, env));
        return await identityRoutes(request, env) ?? new Response(null, { status: 404 });
      } catch (error) { return new Response(error.message, { status: error.status || 500 }); }
    } }`, resolveDir: new URL("..", import.meta.url).pathname, sourcefile: "identity-test.ts" },
    bundle: true, write: false, format: "esm", platform: "node", target: "es2024" });
  pool = new Miniflare(convertV4MiniflareOptions({ host: "127.0.0.1", workers: [{ name: "identity",
    modules: [{ type: "ESModule", path: "worker.mjs", contents: script.outputFiles[0].text }],
    compatibilityDate: "2026-11-18", compatibilityFlags: ["nodejs_compat"],
    bindings: { AUTH_PROVIDERS: JSON.stringify([provider, saml]), PUBLIC_URL: "https://terrapod.example", UI_BROWSER_ENABLED: "true" },
    d1Databases: { DB: "identity-test" }, serviceBindings: { SAML_HELPER: "saml-helper" },
  }, { name: "saml-helper", compatibilityDate: "2026-11-18", modules: [{ type: "ESModule", path: "helper.mjs", contents: `
    export default { async fetch(request) {
      const input = await request.json();
      return Response.json(new URL(request.url).pathname === '/start'
        ? { location: 'https://idp.example/sso?RelayState=' + input.state, request_id: 'request-id' }
        : { subject: 'subject', email: 'test@example.org', assertion_id: 'same-assertion', expires_at: 4102444800 });
    }};` }],
  }] }));
  base = (await pool.ready).origin;
  db = await pool.getD1Database("DB");
  for (const file of ["0001_control.sql", "0010_identity.sql"]) {
    const sql = await readFile(new URL("../migrations/" + file, import.meta.url), "utf8");
    for (const statement of sql.trim().split(/\n(?=CREATE|ALTER|DROP)/)) await db.prepare(statement.trim()).run();
  }
});
after(async () => pool?.dispose());

function authorize(redirect = "http://localhost:10000/callback") {
  const query = new URLSearchParams({ client_id: "terraform-cli", response_type: "code", redirect_uri: redirect,
    state: "state", code_challenge: pkce, code_challenge_method: "S256" });
  return fetch(base + "/oauth/authorize?" + query, { redirect: "manual" });
}

test("CLI authorization only redirects to a valid loopback and binds state to its browser", async () => {
  assert.equal((await authorize("http://localhost:10000@evil.example/callback")).status, 400);
  assert.equal((await authorize("http://localhost:9999/callback")).status, 400);
  const response = await authorize();
  assert.equal(response.status, 302);
  const path = response.headers.get("location");
  assert.equal((await fetch(base + path)).status, 400);
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const login = await fetch(base + path, { headers: { cookie } });
  assert.equal(login.status, 200);
  assert.match(await login.text(), /fixture/);
});

test("authorization code is single-use and bound to its verifier, client, and redirect", async () => {
  const principal = "usr-test", code = "c".repeat(43), redirect = "http://localhost:10000/callback";
  await db.prepare("INSERT INTO identity_principals VALUES (?,?,?,?)").bind(principal, "fixture", "subject", null).run();
  await db.prepare("INSERT INTO identity_cli_codes VALUES (?,?,?,?,?,?)")
    .bind(digest(code), principal, "terraform-cli", redirect, pkce, Math.floor(Date.now() / 1000) + 60).run();
  const form = new URLSearchParams({ grant_type: "authorization_code", code, client_id: "terraform-cli", redirect_uri: redirect, code_verifier: verifier });
  assert.equal((await fetch(base + "/api/v1/auth/token", { method: "POST", body: form })).status, 401);
  const response = await fetch(base + "/oauth/token", { method: "POST", body: form });
  assert.equal(response.status, 200);
  const token = (await response.json()).access_token;
  assert.equal((await (await fetch(base + "/actor", { headers: { authorization: "Bearer " + token } })).json()).id, principal);
  assert.equal((await fetch(base + "/oauth/token", { method: "POST", body: form })).status, 401);
  await db.prepare("UPDATE identity_tokens SET revoked_at = unixepoch() WHERE token_hash = ?").bind(digest(token)).run();
  assert.equal((await fetch(base + "/actor", { headers: { authorization: "Bearer " + token } })).status, 401);
});

test("incorrect PKCE burns the authorization code", async () => {
  const code = "b".repeat(43), redirect = "http://localhost:10000/callback";
  await db.prepare("INSERT INTO identity_cli_codes VALUES (?,?,?,?,?,?)")
    .bind(digest(code), "usr-test", "terraform-cli", redirect, pkce, Math.floor(Date.now() / 1000) + 60).run();
  const form = new URLSearchParams({ grant_type: "authorization_code", code, client_id: "terraform-cli", redirect_uri: redirect, code_verifier: "z".repeat(64) });
  assert.equal((await fetch(base + "/oauth/token", { method: "POST", body: form })).status, 401);
  form.set("code_verifier", verifier);
  assert.equal((await fetch(base + "/oauth/token", { method: "POST", body: form })).status, 401);
});

test("SAML browser state and assertion replay are enforced around the private validator", async () => {
  async function login() {
    const first = await authorize();
    const cookie = first.headers.get("set-cookie").split(";")[0];
    const state = new URL(first.headers.get("location"), base).searchParams.get("cli_state");
    const second = await fetch(base + "/api/v1/auth/cli-sso-redirect?" + new URLSearchParams({ provider: "samlfixture", cli_state: state }),
      { headers: { cookie }, redirect: "manual" });
    assert.equal(second.status, 302);
    const relay = new URL(second.headers.get("location")).searchParams.get("RelayState");
    return { cookie, form: new URLSearchParams({ RelayState: relay, SAMLResponse: "fixture" }) };
  }
  let { cookie, form } = await login();
  assert.equal((await fetch(base + "/api/v1/auth/saml/acs", { method: "POST", body: form, redirect: "manual" })).status, 400);
  let response = await fetch(base + "/api/v1/auth/saml/acs", { method: "POST", headers: { cookie }, body: form, redirect: "manual" });
  assert.equal(response.status, 302);
  ({ cookie, form } = await login());
  response = await fetch(base + "/api/v1/auth/saml/acs", { method: "POST", headers: { cookie }, body: form, redirect: "manual" });
  assert.equal(response.status, 401);
});


test("browser OIDC uses same-origin callback and single-use PKCE sessions", async () => {
  const providers = await (await fetch(base + "/api/terrapod/v1/auth/providers")).json();
  assert.deepEqual(providers.providers, [{ name: "fixture", type: "oidc" }]);
  const query = new URLSearchParams({ provider: "fixture", redirect_uri: "https://terrapod.example/auth/callback", state: "state", code_challenge: pkce, code_challenge_method: "S256", response_type: "code" });
  query.set("redirect_uri", "https://evil.example/auth/callback");
  assert.equal((await fetch(base + "/api/v1/auth/authorize?" + query, { redirect: "manual" })).status, 400);
  query.set("redirect_uri", "https://terrapod.example/auth/callback");
  const cli = await authorize();
  const response = await fetch(base + "/api/terrapod/v1/auth/authorize?" + query, { redirect: "manual" });
  assert.equal(response.status, 302);
  const idp = new URL(response.headers.get("location"));
  assert.equal(idp.searchParams.get("redirect_uri"), "https://terrapod.example/api/v1/auth/callback");
  assert.match(response.headers.get("set-cookie"), /HttpOnly/);
  const cliCookie = cli.headers.get("set-cookie").split(";")[0];
  const uiCookie = response.headers.get("set-cookie").split(";")[0];
  assert.notEqual(cliCookie.split("=")[0], uiCookie.split("=")[0]);
  const bothCookies = { cookie: cliCookie + "; " + uiCookie };
  assert.equal((await fetch(base + cli.headers.get("location"), { headers: bothCookies })).status, 200);

  const callback = base + "/api/v1/auth/callback?state=" + idp.searchParams.get("state");
  const cliCookieOnly = await fetch(callback, { headers: { cookie: cliCookie } });
  assert.equal(cliCookieOnly.status, 400);
  assert.equal(await cliCookieOnly.text(), "Login session unavailable");
  const missingCode = await fetch(callback, { headers: bothCookies });
  assert.equal(missingCode.status, 400);
  assert.equal(await missingCode.text(), "Invalid identity response");

  const code = "u".repeat(43);
  await db.prepare("INSERT INTO identity_cli_codes VALUES (?,?,?,?,?,?)").bind(digest(code), "usr-test", "browser", "https://terrapod.example/auth/callback", pkce, Math.floor(Date.now()/1000)+60).run();
  const form = new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier });
  const cliForm = new URLSearchParams(form);
  cliForm.set("client_id", "browser");
  cliForm.set("redirect_uri", query.get("redirect_uri"));
  assert.equal((await fetch(base + "/oauth/token", { method: "POST", body: cliForm })).status, 401);
  const exchange = () => fetch(base + "/api/terrapod/v1/auth/token", { method: "POST", body: form });
  const result = await exchange();
  assert.equal(result.status, 200);
  const token = (await result.json()).session_token;
  assert.equal((await exchange()).status, 401);
  const session = () => fetch(base + "/api/v1/auth/session", { headers: { authorization: "Bearer " + token } });
  assert.equal((await session()).status, 200);
  await db.prepare("UPDATE identity_tokens SET revoked_at=unixepoch() WHERE token_hash=?").bind(digest(token)).run();
  assert.equal((await session()).status, 401);
});

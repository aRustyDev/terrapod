import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const [action, directory, issuer] = process.argv.slice(2);
const prefix = process.env.TP_FIXTURE_PREFIX;
const subdomain = process.env.TP_WORKERS_SUBDOMAIN;
assert.match(prefix ?? "", /^terrapod-ui-[a-f0-9]{8,12}$/);
assert.match(subdomain ?? "", /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
assert.ok(directory, "Supply the private fixture directory");
const control = `https://${prefix}-control.${subdomain}.workers.dev`;
const web = `https://${prefix}-web.${subdomain}.workers.dev`;
const read = async name => JSON.parse(await readFile(join(directory, name + ".json"), "utf8"));
const write = (name, data) => writeFile(join(directory, name + ".json"), JSON.stringify(data) + "\n", {
  mode: 0o600, flag: "wx",
});
const users = ["approver", "viewer"];
const realm = "terrapod-ui";
const clientID = "terrapod-ui";
const email = username => `${username}@terrapod.example.test`;
const secret = () => randomBytes(32).toString("base64url");
const deploymentSecrets = await read("control");

if (action === "prepare") {
  const credentials = Object.fromEntries(users.map(username => [username, secret()]));
  const clientSecret = secret();
  await write("login", { credentials, clientSecret });
  await write("realm", {
    realm, enabled: true, sslRequired: "external",
    clients: [{ clientId: clientID, enabled: true, protocol: "openid-connect", secret: clientSecret,
      publicClient: false, standardFlowEnabled: true, directAccessGrantsEnabled: false,
      redirectUris: [web + "/api/v1/auth/callback"],
      attributes: { "pkce.code.challenge.method": "S256" } }],
    users: users.map(username => ({
      id: randomUUID(), username, email: email(username), firstName: "TerraPod", lastName: username,
      enabled: true, emailVerified: true,
      credentials: [{ type: "password", value: credentials[username], temporary: false }],
    })),
  });
} else if (action === "oidc") {
  const idp = new URL(issuer);
  assert.equal(idp.protocol, "https:");
  assert.equal(idp.origin, issuer);
  const realmIssuer = issuer + "/realms/" + realm;
  const discovery = await fetch(realmIssuer + "/.well-known/openid-configuration", { redirect: "error" });
  assert.equal(discovery.status, 200, "discover disposable Keycloak");
  const metadata = await discovery.json();
  assert.equal(metadata.issuer, realmIssuer);
  for (const field of ["authorization_endpoint", "token_endpoint", "jwks_uri"]) {
    assert.equal(new URL(metadata[field]).origin, issuer);
  }
  const { clientSecret } = await read("login");
  await write("control-oidc", { ...deploymentSecrets, AUTH_PROVIDERS: JSON.stringify([{
    name: "keycloak", type: "oidc", issuer: realmIssuer, client_id: clientID, client_secret: clientSecret,
    authorization_endpoint: metadata.authorization_endpoint, token_endpoint: metadata.token_endpoint,
    jwks_uri: metadata.jwks_uri,
  }]) });
} else if (action === "seed" || action === "grant") {
  const api = "/api/tfe/v2";
  async function request(path, method, body, expected) {
    const response = await fetch(control + path, { method, redirect: "manual",
      headers: { authorization: "Bearer " + deploymentSecrets.ADMIN_TOKEN,
        ...(body === undefined ? {} : { "content-type": "application/vnd.api+json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.equal(response.status, expected, method + " " + path);
    return (await response.json()).data;
  }
  const document = attributes => ({ data: { attributes } });
  async function upload(url, bytes, expected) {
    assert.equal(new URL(url).origin, control, "fixture uploads must use the isolated runner origin");
    const response = await fetch(url, { method: "PUT", body: bytes, redirect: "manual" });
    assert.equal(response.status, expected, "fixture upload");
  }
  if (action === "seed") {
    const name = "ui-" + randomUUID().slice(0, 8);
    const workspace = await request(api + "/organizations/default/workspaces", "POST",
      document({ name, "execution-mode": "local" }), 201);
    const path = api + "/workspaces/" + workspace.id;
    const lineage = randomUUID();
    const bytes = JSON.stringify({ version: 4, terraform_version: "1.12.4", serial: 1, lineage, outputs: {}, resources: [] });
    await request(path + "/actions/lock", "POST", undefined, 200);
    const state = await request(path + "/state-versions", "POST", document({
      serial: 1, lineage, md5: createHash("md5").update(bytes).digest("hex"),
    }), 201);
    await upload(state.attributes["hosted-state-upload-url"], bytes, 200);
    await request(path + "/actions/unlock", "POST", undefined, 200);
    await request(path, "PATCH", document({ "execution-mode": "remote" }), 200);
    const configuration = await request(path + "/configuration-versions", "POST",
      document({ "auto-queue-runs": false }), 201);
    const archive = await readFile(join(directory, "configuration.tar.gz"));
    await upload(configuration.attributes["upload-url"], archive, 200);
    await write("workspace", { web, name, id: workspace.id, serial: 1,
      sha256: createHash("sha256").update(bytes).digest("hex") });
  } else {
    assert.ok(users.includes(issuer), "Supply approver or viewer");
    const workspace = await read("workspace");
    const realm = await read("realm");
    const subject = realm.users.find(user => user.username === issuer)?.id;
    assert.ok(subject, "Fixture realm is missing a stable user ID");
    const identities = await request("/api/v1/identities", "GET", undefined, 200);
    const principal = identities.find(identity => identity.email === email(issuer) && identity.subject === subject);
    assert.ok(principal, "Sign in to the disposable fixture before assigning capabilities");
    const readCapabilities = ["workspace:read", "state:read", "config:read", "run:read"];
    await request(`/api/v1/identities/${principal.id}/workspaces/${workspace.id}/capabilities`, "PUT", {
      capabilities: issuer === "viewer" ? readCapabilities : [...readCapabilities, "run:plan", "run:apply"],
    }, 200);
  }
} else {
  throw new Error("Expected prepare, oidc, seed, or grant");
}

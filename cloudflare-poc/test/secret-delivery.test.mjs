import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { build } from "esbuild";

const bundled = await build({ entryPoints: ["src/secret-delivery.ts"], bundle: true, platform: "node", format: "esm", write: false });
const { resolveSecretDelivery } = await import("data:text/javascript;base64," + Buffer.from(bundled.outputFiles[0].text).toString("base64"));
const sql = `SELECT workspace_id,run_id,phase,attempt_nonce,fence,secret_version,delivery,ciphertext_sha256
 FROM active WHERE enabled=1 AND expires > unixepoch()`;
function fixture(payload = { CLOUDFLARE_API_TOKEN: "token" }) {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE active(workspace_id,run_id,phase,attempt_nonce,fence,secret_version,delivery,ciphertext_sha256,enabled,expires);
  CREATE TABLE secret_delivery_audit(workspace_id,run_id,phase,attempt_nonce,fence,secret_version,delivery,ciphertext_sha256,accessed_at);`);
  const document = "encrypted document";
  const digest = createHash("sha256").update(document).digest("hex");
  db.prepare("INSERT INTO active VALUES (?,?,?,?,?,?,?,?,1,unixepoch()+60)").run("ws", "run", "plan", "nonce", 1, "sec", "plan-env", digest);
  const env = { DB: { prepare(query) { return { bind(...args) { return { async first() { return db.prepare(query).get(...args) ?? null; } }; } }; } },
    SECRET_DOCS: { async get(key) { assert.equal(key, "ws/sec.json"); return { size: document.length, async text() { return document; } }; } },
    BROKER: { async fetch() { return Response.json(payload); } } };
  return { db, env, selector: { sql, bindings: [] } };
}
test("authorized delivery audits metadata and returns typed map", async () => {
  const { db, env, selector } = fixture();
  const response = await resolveSecretDelivery(env, selector);
  assert.deepEqual(await response.json(), { CLOUDFLARE_API_TOKEN: "token" });
  assert.equal(response.headers.get("x-terrapod-secret-delivery"), "plan-env");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(db.prepare("SELECT count(*) AS n FROM secret_delivery_audit").get().n, 1);
});
test("revocation or expiry during decrypt never delivers plaintext", async () => {
  for (const mutation of ["enabled=0", "expires=unixepoch()", "attempt_nonce='other'", "fence=2", "secret_version='other'"]) {
    const { db, env, selector } = fixture();
    env.BROKER.fetch = async () => { db.exec(`UPDATE active SET ${mutation}`); return Response.json({ CLOUDFLARE_API_TOKEN: "token" }); };
    await assert.rejects(resolveSecretDelivery(env, selector), error => error.status === 409);
    assert.equal(db.prepare("SELECT count(*) AS n FROM secret_delivery_audit").get().n, 0);
  }
});
test("denial, absent binding, digest mismatch, and unsafe environment fail closed", async () => {
  let f = fixture(); f.db.exec("UPDATE active SET enabled=0");
  await assert.rejects(resolveSecretDelivery(f.env, f.selector), error => error.status === 403);
  f = fixture(); f.db.exec("UPDATE active SET secret_version=NULL");
  assert.equal((await resolveSecretDelivery(f.env, f.selector)).status, 204);
  f = fixture(); f.db.exec("UPDATE active SET ciphertext_sha256='wrong'");
  await assert.rejects(resolveSecretDelivery(f.env, f.selector), error => error.status === 503);
  f = fixture({ PATH: "bad" });
  await assert.rejects(resolveSecretDelivery(f.env, f.selector), error => error.status === 503);
});

test("an attempt revoked while reading R2 does not invoke the broker", async () => {
  const { db, env, selector } = fixture();
  const get = env.SECRET_DOCS.get;
  env.SECRET_DOCS.get = async key => {
    const doc = await get(key);
    db.exec("UPDATE active SET enabled=0");
    return doc;
  };
  let decrypted = false;
  env.BROKER.fetch = async () => { decrypted = true; return Response.json({}); };
  await assert.rejects(resolveSecretDelivery(env, selector), error => error.status === 409);
  assert.equal(decrypted, false);
  assert.equal(db.prepare("SELECT count(*) AS n FROM secret_delivery_audit").get().n, 0);
});

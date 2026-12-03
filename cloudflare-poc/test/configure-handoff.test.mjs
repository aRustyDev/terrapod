import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const digest = value => createHash("sha256").update(value).digest("hex");
const key = Buffer.alloc(32, 42);
function encryptedArchive(archive) {
  const header = Buffer.concat([Buffer.from("TPSTATE1"), randomBytes(8)]);
  const frames = [Buffer.from(archive), Buffer.alloc(0)].map((content, index) => {
    const counter = Buffer.alloc(4), size = Buffer.alloc(4);
    counter.writeUInt32BE(index);
    size.writeUInt32BE(content.length);
    const cipher = createCipheriv("aes-256-gcm", key, Buffer.concat([header.subarray(8), counter]));
    cipher.setAAD(Buffer.concat([header, counter, size]));
    return Buffer.concat([size, cipher.update(content), cipher.final(), cipher.getAuthTag()]);
  });
  return Buffer.concat([header, ...frames]);
}
const admin = randomUUID(), poolToken = randomUUID(), pool = "configure-test";
const spec = {
  imageDigest: "sha256:" + "a".repeat(64), configDirectory: "ansible", playbook: "site.yml",
  inventoryPaths: [], declaredInventory: { all: { hosts: { one: {}, two: {} } } },
  dynamicInventory: false, inventoryScripts: false, limit: "", hardLimit: "",
};

test("upstream apply transfers its fence and archive to configure, and configure failure preserves state", async () => {
  const bundle = await build({ entryPoints: ["src/index.ts"], bundle: true,
    format: "esm", platform: "node", target: "es2024", write: false, external: ["cloudflare:workers"] });
  const worker = new Miniflare(convertV4MiniflareOptions({ workers: [{
    name: "control", modules: [{ type: "ESModule", path: "control.mjs", contents: bundle.outputFiles[0].text }],
    compatibilityDate: "2026-11-18", compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "control" }, r2Buckets: { ARTIFACTS: "artifacts" },
    durableObjects: { STATE_EVENTS: { className: "StateEvents", useSQLite: true }, WORKSPACE_LISTS: { className: "WorkspaceLists", useSQLite: true } },
    serviceBindings: { BROKER: async request => {
      assert.equal(new URL(request.url).pathname, "/unwrap");
      assert.equal((await request.json()).wrapped, "wrapped-fixture");
      return Response.json({ key: key.toString("base64url") });
    } },
    bindings: { ADMIN_TOKEN: admin, GRANT_SIGNING_KEY: "a".repeat(64), UPSTREAM_RUNNER_ENABLED: "true",
      CONFIGURE_ENABLED: "true", CONFIGURE_POOL_ID: pool, CONFIGURE_POOL_TOKEN: poolToken },
  }] }));
  try {
    const origin = (await worker.ready).origin, db = await worker.getD1Database("DB"), artifacts = await worker.getR2Bucket("ARTIFACTS");
    for (const name of (await readdir("migrations")).filter(n => n.endsWith(".sql")).sort()) {
      const schema = await readFile("migrations/" + name, "utf8");
      for (const statement of schema.trim().split(/\n(?=CREATE|ALTER|DROP)/)) await db.prepare(statement.trim()).run();
    }
    const sql = (command, ...bind) => db.prepare(command).bind(...bind).run();
    const first = (command, ...bind) => db.prepare(command).bind(...bind).first();
    const call = (path, method = "GET", token = admin, payload, extra = {}) => fetch(origin + path, {
      method, headers: { authorization: "Bearer " + token, ...extra },
      body: payload === undefined ? undefined : typeof payload === "string" ? payload : JSON.stringify(payload),
    });
    const expect = async (response, status) => {
      if (response.status !== status) assert.equal(response.status, status, await response.text());
      return response;
    };
    const workspace = id => first("SELECT lock_owner,fence,latest_version,state_diverged FROM workspaces WHERE id=?", id);

    async function seed(name, mode, override = null) {
      const ws = "ws-" + randomUUID(), cv = "cv-" + randomUUID(), run = "run-" + randomUUID(), nonce = randomUUID();
      const token = "runlease." + randomUUID() + randomUUID(), archive = "original archive for " + name;
      const transfer = mode === "committed" ? "upload-" + randomUUID() : null;
      await artifacts.put(cv, transfer ? encryptedArchive(archive) : archive, { customMetadata: { sha256: digest(archive) } });
      await sql("INSERT INTO workspaces (id,name,execution_mode,created_at) VALUES (?,?,'remote',unixepoch())", ws, name);
      await sql("INSERT INTO configuration_versions (id,workspace_id,actor,source,status,auto_queue_runs,speculative,grant_expires,object_key,size,created_at,encryption_transfer_id)" +
        " VALUES (?,?,'writer','tfe-api','uploaded',1,0,unixepoch()+300,?,?,unixepoch(),?)", cv, ws, cv, archive.length, transfer);
      if (transfer) await sql("INSERT INTO configuration_transfers (id,configuration_id,staging_key,wrapped_key,expires_at) VALUES (?,?,?,'wrapped-fixture',unixepoch()+60)", transfer, cv, "stage/" + cv);
      await expect(await call("/api/v1/workspaces/" + ws + "/configure-after-apply", "PUT", admin, { spec }), 204);
      const state = mode === "divergent" || mode === "noop" ? null : "sv-" + randomUUID();
      const insertState = (actor, fence, leaseHash, leaseNonce) => sql("INSERT INTO state_versions" +
        " (id,workspace_id,actor,fence,serial,lineage,md5,sha256,grant_expires,created_at,runner_lease_hash,runner_lease_nonce)" +
        " VALUES (?,?,?,?,1,'fixture','fixture',?,unixepoch()+300,unixepoch(),?,?)", state, ws, actor, fence, digest(name), leaseHash, leaseNonce);
      const commit = () => sql("UPDATE state_versions SET committed_at=unixepoch() WHERE id=?", state);
      if (mode === "unchanged") { await insertState("initial", 0, null, null); await commit(); }
      await sql("INSERT INTO managed_runs (id,workspace_id,actor,status,created_at,updated_at,configuration_version_id,has_changes,base_version,configure_after_apply)" +
        " VALUES (?,?,'actor','queued',unixepoch(),unixepoch(),?,1,?,?)", run, ws, cv, mode === "unchanged" ? state : null, override);
      await sql("UPDATE managed_runs SET status=?,lease_nonce=?,lease_hash=?,lease_expires=unixepoch()+300,lease_owner='engine' WHERE id=?",
        mode === "noop" ? "planning" : "applying", nonce, digest(token), run);
      const { fence } = await workspace(ws);
      if (mode === "committed") { await insertState("run:" + run, fence, digest(token), nonce); await commit(); }
      if (mode === "unchanged") {
        await sql("INSERT INTO run_unchanged_receipts VALUES (?,?,?,?,?,?,unixepoch())", run, digest(token), nonce, state, fence, digest(name));
      }
      return { ws, cv, run, token, archive, fence, state };
    }

    const { ws, cv, run, token, archive, fence, state } = await seed("committed", "committed");
    await expect(await call("/api/terrapod/v1/runs/" + run.slice(4) + "/apply-result", "POST", token), 200);
    const job = await first("SELECT id,spec,archive_configuration_id FROM configure_runs WHERE parent_run_id=?", run);
    assert.equal(job.archive_configuration_id, cv);
    assert.equal(JSON.parse(job.spec).archiveSha256, digest(archive));
    assert.deepEqual(JSON.parse(job.spec).declaredInventory, spec.declaredInventory);
    assert.deepEqual({ ...await workspace(ws) }, { lock_owner: "configure:" + job.id, fence, latest_version: state, state_diverged: 0 });
    assert.equal((await first("SELECT lease_hash FROM managed_runs WHERE id=?", run)).lease_hash, null);
    const native = "/api/v1/runs/" + run;
    const tfe = "/api/tfe/v2/runs/" + run;
    const apply = "/api/tfe/v2/applies/apply-" + run.slice(4);
    const status = async path => (await (await expect(await call(path), 200)).json()).data.attributes.status;
    await expect(await call(native + "/config", "GET", token), 401);
    for (const action of ["lock", "unlock", "force-unlock"]) {
      await expect(await call("/api/v1/workspaces/" + ws + "/actions/" + action, "POST"), 409);
    }
    await expect(await call("/api/v1/workspaces/" + ws, "DELETE"), 409);
    await expect(await call(native + "/artifacts/apply-log", "PUT", token, "tofu\n"), 204);
    assert.equal(await status(native), "configuring");
    assert.equal(await status(tfe), "applying");
    assert.equal(await status(apply), "running");
    assert.equal(await (await call(apply + "/log")).text(), "\x02tofu\n");

    const claim = await (await expect(await call("/api/v1/configure-runner/claim", "POST", poolToken), 200)).json();
    assert.equal(claim.runId, job.id);
    assert.equal(claim.fence, fence);
    const attempt = "/api/v1/configure-runner/attempts/" + claim.attemptId;
    const phase = (suffix, method, payload) => call(attempt + suffix, method, claim.leaseToken, payload, { "x-terrapod-fence": String(fence) });
    assert.equal(await (await expect(await phase("/archive", "GET"), 200)).text(), archive);
    const targets = [{ name: "one", identity: "1".repeat(64) }, { name: "two", identity: "2".repeat(64) }];
    await expect(await phase("/targets", "PUT", targets), 204);
    const configureLog = "ansible\n#terrapod-host-log v2\n\x1b[32mresult\x1b[0m\n";
    const sidecar = '{"ref":1,"payload":{"stdout":"fixture payload"}}\n';
    const events = [
      { seq: 1, kind: "ok", host: "one", payload: { stdout: "fixture stdout" } },
      { seq: 2, kind: "failed", host: "one", task: "setup", payload: { msg: "test failure", stdout: "fixture stdout" } },
      { seq: 3, kind: "unreachable", host: "two", msg: "test timeout", payload_ref: 1 },
    ].map(record => JSON.stringify(record) + "\n");
    for (const [kind, payload] of [["log", configureLog], ["events", events.join("")], ["payloads", sidecar]]) {
      await expect(await phase("/artifacts/" + kind, "PUT", payload), 204);
    }
    await expect(await phase("/complete", "PUT", { outcome: "failure", exitCode: 2, hosts: [
      { name: "one", ok: 1, changed: 0, failures: 0, unreachable: 0, ignored: 0, rescued: 0, skipped: 0, sawUnreachable: false },
    ] }), 204);
    assert.deepEqual({ ...await workspace(ws) }, { lock_owner: null, fence: fence + 1, latest_version: state, state_diverged: 0 });
    assert.equal(await status(tfe), "errored");
    assert.equal(await status(apply), "errored");
    assert.equal(await (await call(apply + "/log")).text(), "\x02tofu\n" + configureLog + "\x03");
    assert.equal(await (await call(apply + "/log?offset=4&limit=5")).text(), "u\nans");
    const hosts = await (await expect(await call(native + "/host-results"), 200)).json();
    assert.deepEqual(hosts.meta.outstanding, { count: 1, hosts: ["two"] });
    assert.equal(hosts.data[1].attributes.ok, null);
    const readActor = "usr-" + randomUUID(), readToken = "cli." + randomBytes(32).toString("base64url");
    await sql("INSERT INTO identity_principals VALUES (?,'fixture',?,NULL)", readActor, readActor);
    await sql("INSERT INTO identity_tokens VALUES (?,?,unixepoch()+300,NULL)", digest(readToken), readActor);
    await sql("INSERT INTO identity_grants VALUES (?,?,'run:read')", readActor, ws);
    const eventsPath = native + "/host-events";
    const failures = await (await expect(await call(eventsPath + "?host=one", "GET", readToken), 200)).json();
    assert.equal(failures.data.length, 1);
    assert.equal(failures.data[0].attributes.message, "test failure");
    assert.doesNotMatch(JSON.stringify(failures), /fixture stdout/);
    await expect(await call(eventsPath + "/stream", "GET", readToken), 403);
    await expect(await call(native + "/configure-artifacts/events", "GET", readToken), 403);
    await sql("INSERT INTO identity_grants VALUES (?,?,'state:read')", readActor, ws);
    assert.equal(await (await expect(await call(eventsPath + "/stream?host=one", "GET", readToken), 200)).text(), events.slice(0, 2).join(""));
    assert.equal(await (await expect(await call(eventsPath + "/payloads", "GET", readToken), 200)).text(), sidecar);
    const configure = await (await expect(await call(native + "/configure", "GET", readToken), 200)).json();
    assert.equal(configure.data.type, "configures");
    assert.equal(configure.data.attributes.status, "errored");
    const logURL = configure.data.attributes["log-read-url"];
    assert.equal(await (await expect(await fetch(logURL), 200)).text(), configureLog);
    assert.equal(await (await expect(await fetch(logURL + "?format=plain&offset=8&limit=6"), 200)).text(), "result");
    const wrongURL = logURL.replace(/~([A-Za-z0-9_-])(?=[A-Za-z0-9_-]{42}\/log$)/, (_, char) => "~" + (char === "A" ? "B" : "A"));
    await expect(await fetch(wrongURL), 403);

    const retry = () => call(native + "/actions/retry", "POST", admin, { "only-outstanding-hosts": true }, { "idempotency-key": "one" });
    const created = await (await expect(await retry(), 201)).json();
    assert.equal((await (await expect(await retry(), 200)).json()).data.id, created.data.id);
    const retryRow = await first("SELECT spec FROM configure_runs WHERE id=?", created.data.id);
    assert.deepEqual(JSON.parse(retryRow.spec).retryTargets, [targets[1]]);

    for (const [mode, result] of [["unchanged", 200], ["divergent", 409]]) {
      const seeded = await seed(mode, mode);
      await expect(await call("/api/v1/runs/" + seeded.run + "/apply-result", "POST", seeded.token), result);
      assert.equal(Boolean(await first("SELECT id FROM configure_runs WHERE parent_run_id=?", seeded.run)), result === 200);
      const current = await workspace(seeded.ws);
      assert.equal(current.latest_version, seeded.state);
      assert.equal(current.state_diverged, Number(result === 409));
    }

    for (const [name, mode, outcome, shouldConfigure] of [
      ["native-committed", "committed", "success", true],
      ["native-unchanged", "unchanged", "unchanged", true],
      ["native-failed", "committed", "failure", false],
      ["native-wrong-digest", "unchanged", "unchanged", false],
    ]) {
      const direct = await seed(name, mode);
      const payload = { outcome };
      if (outcome === "unchanged") payload["state-sha256"] = digest(shouldConfigure ? name : "different state");
      const response = await expect(await call("/internal/runner/runs/" + direct.run + "/complete", "POST", direct.token, payload), 200);
      assert.equal((await response.json()).data.attributes.status, shouldConfigure ? "applied" : "state_diverged");
      const child = await first("SELECT id FROM configure_runs WHERE parent_run_id=?", direct.run);
      const current = await workspace(direct.ws);
      assert.equal(current.latest_version, direct.state);
      assert.equal(current.lock_owner, shouldConfigure ? "configure:" + child.id : null);
      assert.equal(current.fence, direct.fence + Number(!shouldConfigure));
      assert.equal(Boolean(child), shouldConfigure);
    }

    const skip = await seed("explicit-skip", "committed", 0);
    await expect(await call("/api/v1/runs/" + skip.run + "/apply-result", "POST", skip.token), 200);
    assert.equal(await first("SELECT id FROM configure_runs WHERE parent_run_id=?", skip.run), null);
    assert.equal((await workspace(skip.ws)).lock_owner, null);

    const noop = await seed("no-changes", "noop");
    const plan = "/api/v1/runs/" + noop.run;
    await expect(await call(plan + "/artifacts/plan-file", "PUT", noop.token, "plan"), 204);
    await expect(await call(plan + "/plan-result", "POST", noop.token, { has_changes: false }), 200);
    assert.equal(await first("SELECT id FROM configure_runs WHERE parent_run_id=?", noop.run), null);
    assert.equal(await status("/api/tfe/v2/runs/" + noop.run), "planned_and_finished");
    assert.equal((await workspace(noop.ws)).lock_owner, null);
    const createRun = (attributes, workspaceID = noop.ws, configID = noop.cv) => call("/api/tfe/v2/runs", "POST", admin, {
      data: { type: "runs", attributes: { "save-plan": true, ...attributes }, relationships: {
        workspace: { data: { type: "workspaces", id: workspaceID } },
        "configuration-version": { data: { type: "configuration-versions", id: configID } },
      } },
    });
    const settingsPath = "/api/v1/workspaces/" + noop.ws + "/configure-after-apply";
    await expect(await call(settingsPath, "DELETE"), 204);
    await expect(await createRun({ "configure-after-apply": true }), 422);
    await expect(await call(settingsPath, "PUT", admin, { spec }), 204);
    for (const override of [undefined, false, true]) {
      const attributes = override === undefined ? {} : { "configure-after-apply": override };
      const created = await (await expect(await createRun(attributes), 201)).json();
      const row = await first("SELECT configure_after_apply FROM managed_runs WHERE id=?", created.data.id);
      assert.equal(row.configure_after_apply, override === undefined ? null : Number(override));
      const details = await (await expect(await call("/api/v1/runs/" + created.data.id + "/configure"), 200)).json();
      assert.equal(details.data.attributes.status, override === false ? "unreachable" : "pending");
    }
    await expect(await createRun({ "configure-after-apply": true, "is-destroy": true }), 422);
    await expect(await createRun({ "configure-after-apply": true, "plan-only": true, "save-plan": false }), 422);
    await expect(await createRun({ "configure-after-apply": true, "refresh-only": true }), 422);
    await expect(await call(settingsPath, "DELETE"), 409);

    const standalone = await (await expect(await call("/api/v1/workspaces/" + noop.ws + "/configure-runs", "POST", admin,
      { "configuration-version": noop.cv, spec }), 201)).json();
    assert.match(standalone.data.id, /^cfg-/);
    assert.equal(standalone.data.attributes["run-kind"], "configure");
    assert.equal((await workspace(noop.ws)).lock_owner, "configure:" + standalone.data.id);
  } finally { await worker.dispose(); }
});

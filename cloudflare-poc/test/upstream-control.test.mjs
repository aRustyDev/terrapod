import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const project = new URL("../", import.meta.url);
const admin = randomBytes(24).toString("hex");

test("primary private runner requires an administrator opt-in for the exact workspace and pool", async () => {
  const bundle = await build({ entryPoints: [fileURLToPath(new URL("src/index.ts", project))], bundle: true,
    format: "esm", platform: "node", target: "es2024", write: false, external: ["cloudflare:workers"] });
  const worker = new Miniflare(convertV4MiniflareOptions({ workers: [{
    name: "control", modules: [{ type: "ESModule", path: "control.mjs", contents: bundle.outputFiles[0].text }],
    compatibilityDate: "2026-11-18", compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "control" }, r2Buckets: { STATE: "state", STAGING: "staging", ARTIFACTS: "artifacts", SECRET_DOCS: "secrets" },
    durableObjects: { STATE_EVENTS: { className: "StateEvents", useSQLite: true }, WORKSPACE_LISTS: { className: "WorkspaceLists", useSQLite: true } },
    bindings: { ADMIN_TOKEN: admin, GRANT_SIGNING_KEY: "a".repeat(64), UPSTREAM_RUNNER_ENABLED: "true", PRIMARY_PRIVATE_RUNNER: "true" },
  }] }));
  try {
    const origin = (await worker.ready).origin, db = await worker.getD1Database("DB");
    for (const name of (await readdir(new URL("migrations/", project))).filter(n => n.endsWith(".sql")).sort()) {
      const schema = await readFile(new URL("migrations/" + name, project), "utf8");
      for (const statement of schema.replace(/^--.*$/gm, "").trim().split(/\n(?=CREATE|ALTER|DROP)/)) await db.prepare(statement.trim()).run();
    }
    const ws = "ws-" + randomUUID(), pool = "apool-" + randomUUID(), otherPool = "apool-" + randomUUID();
    const listener = "listener-" + randomUUID(), run = "run-" + randomUUID(), nonce = randomUUID();
    const token = "runlease." + nonce + randomUUID();
    await db.prepare("INSERT INTO workspaces (id,name,created_at) VALUES (?,'opt-in',unixepoch())").bind(ws).run();
    for (const id of [pool, otherPool]) await db.prepare("INSERT INTO listener_pools VALUES (?,?,'default',unixepoch())").bind(id, id).run();
    await db.prepare("INSERT INTO workspace_pool_assignments VALUES (?,?,0)").bind(ws, pool).run();
    await db.prepare("INSERT INTO private_listeners (id,namespace,fingerprint,public_key,expires_at) VALUES (?,'default',?,'key',unixepoch()+300)").bind(listener, randomUUID()).run();
    await db.prepare("INSERT INTO listener_names VALUES ('fixture',?,?)").bind(pool, listener).run();
    await db.prepare("INSERT INTO managed_runs (id,workspace_id,actor,status,created_at,updated_at) VALUES (?,?,'actor','queued',unixepoch(),unixepoch())").bind(run, ws).run();
    await db.prepare("UPDATE managed_runs SET status='planning',lease_nonce=?,lease_hash=?,lease_expires=unixepoch()+300,lease_owner=? WHERE id=?")
      .bind(nonce, createHash("sha256").update(token).digest("hex"), listener, run).run();
    const opt = `${origin}/api/v1/workspaces/${ws}/private-runner-pools/${pool}`;
    const policy = () => fetch(`${origin}/api/v1/runs/${run}/policy-bundle`, { headers: { authorization: `Bearer ${token}` } });
    const put = (authorization, data) => fetch(opt, { method: "PUT", headers: { authorization: `Bearer ${authorization}` }, body: JSON.stringify(data) });
    const workspaceToken = "workspace-" + randomUUID();
    await db.prepare("INSERT INTO workspace_tokens VALUES (?,?,?)").bind(createHash("sha256").update(workspaceToken).digest("hex"), ws, "workspace-user").run();
    const history = `${origin}/api/tfe/v2/workspaces/${ws}/runs`;
    const historyHeaders = {authorization:`Bearer ${workspaceToken}`};
    const firstPage = await fetch(`${history}?page%5Bsize%5D=1`,{headers:historyHeaders});
    assert.equal(firstPage.status,200);
    const historyBody = await firstPage.json();
    assert.equal(historyBody.data[0].id,run);
    assert.deepEqual(historyBody.meta.pagination,{"current-page":1,"page-size":1,"total-count":1,"total-pages":1});
    assert.equal((await (await fetch(`${history}?page%5Bsize%5D=1&page%5Bnumber%5D=2`,{headers:historyHeaders})).json()).data.length,0);
    assert.equal((await fetch(history,{headers:{authorization:"Bearer wrong"}})).status,401);
    const otherWorkspace="ws-"+randomUUID();
    await db.prepare("INSERT INTO workspaces (id,name,created_at) VALUES (?,'other-history',unixepoch())").bind(otherWorkspace).run();
    assert.equal((await fetch(`${origin}/api/tfe/v2/workspaces/${otherWorkspace}/runs`,{headers:historyHeaders})).status,404);
    const newerRun="run-"+randomUUID();
    await db.prepare("INSERT INTO managed_runs (id,workspace_id,actor,status,created_at,updated_at) VALUES (?,?,'actor','queued',unixepoch()+1,unixepoch()+1)").bind(newerRun,ws).run();
    const firstOfTwo=await (await fetch(`${history}?page%5Bsize%5D=1`,{headers:historyHeaders})).json();
    const secondOfTwo=await (await fetch(`${history}?page%5Bsize%5D=1&page%5Bnumber%5D=2`,{headers:historyHeaders})).json();
    assert.equal(firstOfTwo.data[0].id,newerRun);assert.equal(secondOfTwo.data[0].id,run);
    assert.equal(firstOfTwo.meta.pagination["total-pages"],2);
    assert.equal((await fetch(`${history}?page%5Bnumber%5D=bad`,{headers:historyHeaders})).status,422);
    assert.equal((await policy()).status, 404);
    assert.equal((await put("wrong", { "no-policy": true, "no-cloud-identity": true })).status, 401);
    assert.equal((await put(workspaceToken, { "no-policy": true, "no-cloud-identity": true })).status, 403);
    assert.equal((await put(admin, { "no-policy": true })).status, 422);
    const unassigned = await fetch(`${origin}/api/v1/workspaces/${ws}/private-runner-pools/${otherPool}`, {
      method: "PUT", headers: { authorization: `Bearer ${admin}` },
      body: JSON.stringify({ "no-policy": true, "no-cloud-identity": true }),
    });
    assert.equal(unassigned.status, 409);
    assert.equal((await put(admin, { "no-policy": true, "no-cloud-identity": true })).status, 200);
    assert.equal((await db.prepare("SELECT count(*) AS total FROM audit WHERE workspace_id=? AND action=?").bind(ws, "workspace.private_runner.enabled:" + pool).first()).total, 1);
    assert.equal((await policy()).status, 200);
    const cloud = () => fetch(`${origin}/api/v1/runs/${run}/cloud-identity-tokens`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ discovery: "ok", providers: [] }) });
    assert.equal((await cloud()).status, 204);
    const discovered = input => fetch(`${origin}/api/v1/runs/${run}/cloud-identity-tokens`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(input) });
    assert.equal((await discovered({ discovery: "ok", providers: ["aws"] })).status, 204);
    assert.equal((await discovered({ discovery: "failed", providers: [] })).status, 403);
    await db.prepare("UPDATE managed_runs SET lease_expires=unixepoch()-1 WHERE id=?").bind(run).run();
    assert.equal((await cloud()).status, 401);
    await db.prepare("UPDATE managed_runs SET lease_expires=unixepoch()+300 WHERE id=?").bind(run).run();
    await db.prepare("DELETE FROM workspace_pool_assignments WHERE workspace_id=? AND pool_id=?").bind(ws, pool).run();
    assert.equal((await policy()).status, 404);
    assert.equal((await cloud()).status, 503);
    const remove = () => fetch(opt, { method: "DELETE", headers: { authorization: `Bearer ${admin}` } });
    assert.equal((await remove()).status, 409);
    await db.prepare("UPDATE managed_runs SET status='cancelled' WHERE id=?").bind(run).run();
    assert.equal((await remove()).status, 204);
    assert.equal((await db.prepare("SELECT count(*) AS total FROM audit WHERE workspace_id=? AND action=?").bind(ws, "workspace.private_runner.disabled:" + pool).first()).total, 1);
  } finally { await worker.dispose(); }
});

test("control entrypoint gates upstream routes and authenticates result-before-binary", async () => {
  const bundle = await build({ entryPoints:[fileURLToPath(new URL("src/index.ts",project))], bundle:true,
    format:"esm", platform:"node", target:"es2024", write:false, external:["cloudflare:workers"] });
  for (const [enabled, policyDisabled] of [[false,false],[true,false],[true,true]]) {
    const worker = new Miniflare(convertV4MiniflareOptions({workers:[{
      name:"control", modules:[{type:"ESModule",path:"control.mjs",contents:bundle.outputFiles[0].text}],
      compatibilityDate:"2026-11-18",compatibilityFlags:["nodejs_compat"],
      d1Databases:{DB:"control"},r2Buckets:{STATE:"state",STAGING:"staging",ARTIFACTS:"artifacts",SECRET_DOCS:"secrets"},
      durableObjects:{STATE_EVENTS:{className:"StateEvents",useSQLite:true},WORKSPACE_LISTS:{className:"WorkspaceLists",useSQLite:true}},
      bindings:{ADMIN_TOKEN:admin, GRANT_SIGNING_KEY:"a".repeat(64), ...(enabled?{UPSTREAM_RUNNER_ENABLED:"true"}:{}), ...(policyDisabled?{UPSTREAM_POLICY_DISABLED:"true",UPSTREAM_CLOUD_IDENTITY_DISABLED:"true"}:{})},
    }]}));
    try {
      const origin=(await worker.ready).origin, db=await worker.getD1Database("DB");
      for (const name of (await readdir(new URL("migrations/",project))).filter(n=>n.endsWith('.sql')).sort()) {
        const schema=await readFile(new URL("migrations/"+name,project),"utf8");
        for(const statement of schema.replace(/^--.*$/gm, "").trim().split(/\n(?=CREATE|ALTER|DROP)/)) await db.prepare(statement.trim()).run();
      }
      const workspace="ws-"+randomUUID(), run="run-"+randomUUID(), token="runlease."+randomUUID()+randomUUID();
      await db.prepare("INSERT INTO workspaces (id,name,created_at) VALUES (?,'control-integration',unixepoch())").bind(workspace).run();
      await db.prepare("INSERT INTO managed_runs (id,workspace_id,actor,status,created_at,updated_at) VALUES (?,?,'actor','queued',unixepoch(),unixepoch())").bind(run,workspace).run();
      await db.prepare("UPDATE managed_runs SET status='planning',lease_nonce=?,lease_hash=?,lease_expires=unixepoch()+300,lease_owner='fixture' WHERE id=?")
        .bind(randomUUID(),createHash('sha256').update(token).digest('hex'),run).run();
      const base=origin+"/api/terrapod/v1/runs/"+(enabled ? run.slice(4) : run);
      const request=(suffix,authorization,body)=>fetch(base+suffix,{method:'POST',headers:{authorization:'Bearer '+authorization},body:JSON.stringify(body)});
      if (!enabled) {
        assert.equal((await request('/plan-result',admin,{has_changes:true})).status,404);
        assert.equal((await db.prepare("SELECT status FROM managed_runs WHERE id=?").bind(run).first()).status,'planning');
      } else {
        const cloud=(authorization,providers=['terraform'],discovery='ok')=>fetch(base+'/cloud-identity-tokens',{
          method:'POST',headers:{authorization:'Bearer '+authorization},body:JSON.stringify({providers,discovery})});
        assert.equal((await cloud('wrong')).status,401);
        assert.equal((await cloud(token)).status,policyDisabled?204:503);
        if (policyDisabled) {
          assert.equal((await cloud(token,[])).status,204);
          assert.equal((await cloud(token,['aws'])).status,403);
          assert.equal((await cloud(token,[],'unparsed')).status,403);
        }
        const policy=(authorization)=>fetch(base+'/policy-bundle',{headers:{authorization:'Bearer '+authorization}});
        assert.equal((await policy('wrong')).status,401);
        const policyResult=await policy(token);
        assert.equal(policyResult.status,policyDisabled ? 200 : 404);
        if (policyDisabled) assert.deepEqual(await policyResult.json(),{policy_sets:[],context:{}});
        assert.equal((await request('/plan-result','wrong',{has_changes:true})).status,401);
        assert.equal((await request('/plan-result',token,{has_changes:true})).status,200);
        assert.equal((await db.prepare("SELECT status FROM managed_runs WHERE id=?").bind(run).first()).status,'planning');
        const put=await fetch(base+'/artifacts/plan-file',{method:'PUT',headers:{authorization:'Bearer '+token},body:'reviewed binary'});
        assert.equal(put.status,204,await put.text());
        const record=await db.prepare("SELECT status,plan_digest FROM managed_runs WHERE id=?").bind(run).first();
        assert.equal(record.status,'planned'); assert.equal(record.plan_digest,createHash('sha256').update('reviewed binary').digest('hex'));
        if (policyDisabled) {
          assert.equal((await policy(token)).status,409);
          assert.equal((await cloud(token)).status,409);
          await db.prepare("UPDATE managed_runs SET lease_expires=unixepoch()-1 WHERE id=?").bind(run).run();
          assert.equal((await cloud(token)).status,401);
        }
        const key=run+'/test-json', json='{"sensitive":"value"}';
        await (await worker.getR2Bucket('ARTIFACTS')).put(key,json);
        await db.prepare("UPDATE run_attempts SET upstream_json_key=? WHERE run_id=? AND phase='plan'").bind(key,run).run();
        const runReader='usr-'+randomUUID(), stateReader='usr-'+randomUUID();
        const readToken='cli.'+randomBytes(32).toString('base64url'), stateToken='cli.'+randomBytes(32).toString('base64url');
        for(const [id,token,capability] of [[runReader,readToken,'run:read'],[stateReader,stateToken,'state:read']]) {
          await db.prepare("INSERT INTO identity_principals VALUES (?,'fixture',?,NULL)").bind(id,id).run();
          await db.prepare("INSERT INTO identity_tokens VALUES (?,?,unixepoch()+300,NULL)").bind(createHash('sha256').update(token).digest('hex'),id).run();
          await db.prepare("INSERT INTO identity_grants VALUES (?,?,?)").bind(id,workspace,capability).run();
        }
        const jsonPath=origin+'/api/tfe/v2/plans/plan-'+run.slice(4)+'/json-output';
        assert.equal((await fetch(jsonPath,{headers:{authorization:'Bearer '+readToken}})).status,403);
        const permitted=await fetch(jsonPath,{headers:{authorization:'Bearer '+stateToken}});
        assert.equal(permitted.status,200);assert.equal(await permitted.text(),json);

      }
    } finally { await worker.dispose(); }
  }
});

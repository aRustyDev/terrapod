import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { build } from "esbuild";

const built = await build({ stdin: { contents: 'export {publishVcsStatuses} from "./src/vcs.ts"; export {handleVcsConnections} from "./src/vcs-connections.ts";', resolveDir: process.cwd() }, bundle: true, platform: "node", format: "esm", write: false });
const { publishVcsStatuses, handleVcsConnections } = await import("data:text/javascript;base64," + Buffer.from(built.outputFiles[0].text).toString("base64"));

test("VCS status remains running through configure handoff and publishes terminal failure", async () => {
  const sqlite = new DatabaseSync(":memory:");
  for (const name of (await readdir("migrations")).filter(n => /^\d{4}_.+\.sql$/.test(n)).sort()) sqlite.exec(await readFile("migrations/" + name, "utf8"));
  const DB = { prepare(sql) { return { async all() { return { results: sqlite.prepare(sql).all() }; }, bind(...args) { const statement = sqlite.prepare(sql); return {
    async first() { return statement.get(...args) ?? null; }, async all() { return { results: statement.all(...args) }; }, async run() { return statement.run(...args); },
  }; } }; } };
  const key = "a".repeat(64), states = [];
  const connection = await handleVcsConnections(new Request("https://fixture/connections", { method: "POST", body: JSON.stringify({ data: { type: "vcs-connections", attributes: { name: "fixture", provider: "gitlab", token: "fixture", "allowed-repositories": ["fixture/repo"] } } }) }), DB, key);
  const connectionID = (await connection.json()).data.id;
  const env = { DB, VCS_FIXTURE_KEY: key, CONFIGURE_ENABLED: "true", VCS_FIXTURE: { async fetch(request) { states.push((await request.json()).state); return Response.json({}); } } };
  sqlite.exec("INSERT INTO workspaces (id,name,created_at) VALUES ('ws','fixture',1)");
  sqlite.exec("INSERT INTO managed_runs (id,workspace_id,actor,status,lease_expires,created_at,updated_at) VALUES ('run','ws','actor','applying',unixepoch()+300,1,1)");
  sqlite.prepare("INSERT INTO vcs_run_status (run_id,connection_id,repository,commit_sha,branch,context) VALUES ('run',?,'fixture/repo',?,'main','terrapod/run')").run(connectionID, "1".repeat(40));
  await publishVcsStatuses(env);
  assert.deepEqual(states, ["running"]);
  sqlite.exec("INSERT INTO configure_runs (id,workspace_id,actor,pool,archive_key,spec,deadline_seconds,status,created_at,parent_run_id) VALUES ('cfg','ws','actor','pool','archive','{}',1200,'queued',1,'run')");
  assert.equal(sqlite.prepare("SELECT status FROM managed_runs WHERE id='run'").get().status, "applied");
  await publishVcsStatuses(env);
  assert.deepEqual(states, ["running", "running"]);
  const before = sqlite.prepare("SELECT generation,delivered FROM vcs_run_status WHERE run_id='run'").get();
  assert.equal(before.generation, before.delivered);
  sqlite.exec("UPDATE configure_runs SET status='failed' WHERE id='cfg'");
  assert.equal(sqlite.prepare("SELECT generation FROM vcs_run_status WHERE run_id='run'").get().generation, before.generation + 1);
  await publishVcsStatuses(env);
  assert.deepEqual(states, ["running", "running", "failed"]);
  sqlite.close();
});

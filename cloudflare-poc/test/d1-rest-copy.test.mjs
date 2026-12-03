import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { d1RestCopy } from "../deploy/d1-rest-copy.mjs";

const account = "a".repeat(32);
const source = "11111111-1111-4111-8111-111111111111";
const target = "22222222-2222-4222-8222-222222222222";
const sql = Buffer.from("CREATE TABLE t (v BLOB); INSERT INTO t VALUES (X'00FF');\n");

test("schema-first export preserves quoted semicolons and trigger bodies", () => {
  const source = [
    "PRAGMA defer_foreign_keys=TRUE;",
    "CREATE TABLE managed_runs (value TEXT REFERENCES secret_versions(value));",
    "INSERT INTO managed_runs VALUES ('value;with;semicolons\r\nand newline');",
    "CREATE TABLE secret_versions (value TEXT PRIMARY KEY);",
    "INSERT INTO secret_versions VALUES ('value;with;semicolons\r\nand newline');",
    "CREATE TRIGGER guard BEFORE DELETE ON managed_runs BEGIN SELECT RAISE(ABORT, 'protected;still'); END;",
  ].join("\n");
  const result = spawnSync("python3", ["deploy/d1-schema-first.py"], {input:source, encoding:"utf8"});
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.indexOf("CREATE TABLE secret_versions") < result.stdout.indexOf("INSERT INTO managed_runs"));
  assert.ok(result.stdout.indexOf("INSERT INTO secret_versions") < result.stdout.indexOf("INSERT INTO managed_runs"));
  assert.ok(result.stdout.includes("SELECT RAISE(ABORT, 'protected;still'); END;"));
  assert.equal((result.stdout.match(/\r\n/g) ?? []).length, 2);
  const verify = spawnSync("python3", ["-c", [
    "import sqlite3,sys",
    "db=sqlite3.connect(':memory:')",
    "db.execute('PRAGMA foreign_keys=ON')",
    "db.executescript(sys.stdin.buffer.read().decode('utf-8'))",
    "assert db.execute('SELECT value FROM managed_runs').fetchone()[0] == 'value;with;semicolons\\r\\nand newline'",
  ].join("; ")], {input:result.stdout, encoding:"utf8"});
  assert.equal(verify.status, 0, verify.stderr);
  const invalid = spawnSync("python3", ["deploy/d1-schema-first.py"], {input:"CREATE TABLE x (id TEXT", encoding:"utf8"});
  assert.notEqual(invalid.status, 0);
  const unknown = spawnSync("python3", ["deploy/d1-schema-first.py"], {input:"CREATE TABLE unknown (x); INSERT INTO unknown VALUES (1);", encoding:"utf8"});
  assert.notEqual(unknown.status, 0);
});

test("D1 REST copy polls export and import while keeping credentials off signed URLs", async () => {
  const calls = [];
  const etag = createHash("md5").update(sql).digest("hex");
  const fetcher = async (input, options = {}) => {
    const url = new URL(input); calls.push({ host: url.hostname, options });
    if (url.hostname !== "api.cloudflare.com") {
      assert.equal(options.headers?.authorization, undefined);
      if (options.method === "PUT") {
        assert.deepEqual(options.body, sql);
        return new Response(null, { status: 200, headers: { etag: `"${etag}"` } });
      }
      return new Response(sql);
    }
    assert.equal(options.headers.authorization, "Bearer fixture-token");
    const body = JSON.parse(options.body);
    if (url.pathname.endsWith("/export")) {
      if (!body.current_bookmark) return Response.json({ success: true, result: { at_bookmark: "source" } });
      return Response.json({ success: true, result: { status: "complete", at_bookmark: "source", result: { signed_url: "https://fixture.r2.cloudflarestorage.com/export" } } });
    }
    if (body.action === "init") return Response.json({ success: true, result: { filename: "fixture.sql", upload_url: "https://fixture.r2.cloudflarestorage.com/import" } });
    if (body.action === "ingest") return Response.json({ success: true, result: { at_bookmark: "target" } });
    return Response.json({ success: true, result: { status: "complete", result: { final_bookmark: "done" } } });
  };
  const copy = d1RestCopy({ account, token: "fixture-token", fetcher, pause: async () => {} });
  const exported = await copy.exportSQL(source);
  assert.deepEqual(exported.sql, sql);
  assert.equal(exported.bookmark, "source");
  assert.deepEqual(await copy.importSQL(target, exported.sql), { bookmark: "done" });
  assert.equal(calls.filter(call => call.host !== "api.cloudflare.com").length, 2);
});

test("D1 REST copy rejects redirects, unexpected signed origins and oversized content", async () => {
  const api = result => async () => Response.json({ success: true, result });
  const badOrigin = d1RestCopy({ account, token: "fixture-token", fetcher: api({ status: "complete", result: { signed_url: "https://example.com/file" } }) });
  await assert.rejects(badOrigin.exportSQL(source), /unsupported signed object URL/);
  const redirected = d1RestCopy({ account, token: "fixture-token", fetcher: async () => new Response(null, { status: 302 }) });
  await assert.rejects(redirected.exportSQL(source), /HTTP 302/);
  const limited = d1RestCopy({ account, token: "fixture-token", maxBytes: 2 });
  await assert.rejects(limited.importSQL(target, sql), /Invalid D1 import size/);
  const failed = d1RestCopy({ account, token: "fixture-token", fetcher: async () => Response.json({success:true,result:{success:false,error:"fixture import error"}}) });
  await assert.rejects(failed.exportSQL(source), /D1 export failed/);
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { authorization, workerFixture } from "./worker.mjs";

test("health uses the D1 binding", async t => {
  const { mf } = await workerFixture();
  t.after(() => mf.dispose());
  const response = await mf.dispatchFetch("https://test/healthz");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ready: true, sealed: true });
});

test("private grants and multipart artifact integrity", async t => {
  const { mf, artifacts } = await workerFixture({ entry: "test/core-worker.ts" });
  t.after(() => mf.dispose());
  const body = Buffer.alloc(9 * 1024 * 1024, 17);
  const digest = createHash("sha256").update(body).digest("hex");
  const upload = (expected, auth = authorization("publisher")) => mf.dispatchFetch("https://test/test/upload", {
    method: "PUT", body, headers: { ...auth, digest: expected },
  });
  const invalid = await upload("0".repeat(64));
  assert.equal(invalid.status, 400, await invalid.text());
  assert.equal((await artifacts.list()).objects.length, 0);
  const unauthorized = await mf.dispatchFetch("https://test/test/upload", { method: "PUT", body: "denied" });
  assert.equal(unauthorized.status, 401);
  const response = await upload(digest);
  assert.equal(response.status, 200, await response.clone().text());
  const grant = await response.json();
  assert.equal(grant.sha256, digest);
  assert.equal(grant.size, body.length);
  const privatePath = new URL(grant.url);
  privatePath.search = "";
  assert.equal((await mf.dispatchFetch(privatePath)).status, 404);
  const ranged = await mf.dispatchFetch(grant.url, { headers: { range: "bytes=7-16" } });
  assert.equal(ranged.status, 206);
  assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), body.subarray(7, 17));
  const downloaded = await mf.dispatchFetch(grant.url);
  assert.equal(downloaded.status, 200);
  assert.equal(createHash("sha256").update(Buffer.from(await downloaded.arrayBuffer())).digest("hex"), digest);
});

test("sealed transit denies upstream before invoking the transport", async t => {
  let attempts = 0;
  const { mf } = await workerFixture({
    entry: "test/core-worker.ts", bindings: { UPSTREAMS: "https://fixtures.example" },
    serviceBindings: { UPSTREAM: () => { attempts++; return new Response("blocked", { status: 503 }); } },
  });
  t.after(() => mf.dispose());
  assert.equal((await mf.dispatchFetch("https://test/test/upstream")).status, 404);
  assert.equal(attempts, 0);
});

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

async function load(file, symbol) {
  const contents = await readFile("src/" + file, "utf8");
  const output = await build({ stdin: { contents: contents + `\nexport { ${symbol} as fixtureSigner };`,
    resolveDir: resolve("src"), sourcefile: file, loader: "ts" }, bundle: true, platform: "node", format: "esm", write: false });
  return (await import("data:text/javascript;base64," + Buffer.from(output.outputFiles[0].text).toString("base64"))).fixtureSigner;
}

test("all staging paths sign temporary session credentials into object-scoped URLs", async () => {
  const signers = await Promise.all([load("control.ts", "storageGrant"), load("configuration-transfer.ts", "uploadURL"),
    load("upstream-artifact-transfer.ts", "uploadURL")]);
  const request = new Request("https://fixture.example/");
  const env = { R2_ACCOUNT_ID: "fixture-account", R2_STAGING_BUCKET: "private-staging", R2_STAGING_ACCESS_KEY_ID: "fixture-access",
    R2_STAGING_SECRET_ACCESS_KEY: "fixture-secret", R2_STAGING_SESSION_TOKEN: "fixture+session/token=" };
  const expiry = Math.floor(Date.now() / 1000) + 300;
  const inputs = [[request, env, { id: "sv-1", workspace_id: "ws-1" }, { id: "upl-1", expires_at: expiry }],
    [request, env, { id: "upl-2", configuration_id: "cv-1", staging_key: "configuration/fixture.tps", expires_at: expiry }],
    [request, env, { id: "upl-3", run_id: "run-1", kind: "plan-log", staging_key: "artifacts/fixture.tps", expires_at: expiry }]];
  for (let i = 0; i < signers.length; i++) {
    const signed = new URL(await signers[i](...inputs[i]));
    assert.equal(signed.searchParams.get("X-Amz-Security-Token"), env.R2_STAGING_SESSION_TOKEN, `staging signer ${i}`);
    assert.equal(signed.hostname, "fixture-account.r2.cloudflarestorage.com");
    assert.ok(signed.pathname.startsWith("/private-staging/"));
    assert.match(signed.searchParams.get("X-Amz-Signature") ?? "", /^[a-f0-9]{64}$/);
    assert.match(signed.searchParams.get("X-Amz-SignedHeaders") ?? "", /if-none-match/);
    const noSession = { ...env, R2_STAGING_SESSION_TOKEN: undefined };
    const without = new URL(await signers[i](...inputs[i].map(value => value === env ? noSession : value)));
    assert.equal(without.searchParams.has("X-Amz-Security-Token"), false);
    assert.notEqual(without.searchParams.get("X-Amz-Signature"), signed.searchParams.get("X-Amz-Signature"));
  }
});

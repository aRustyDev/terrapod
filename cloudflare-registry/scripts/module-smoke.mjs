import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const [origin, credentialFile, publisherBinary, ...clients] = process.argv.slice(2);
if (!origin || !credentialFile || !publisherBinary || !clients.length) {
  throw new Error("Usage: node scripts/module-smoke.mjs <https-origin> <fixture-credentials-file> <publisher-binary> <client>...");
}
const host = new URL(origin).host;
const { tokens } = JSON.parse(await readFile(credentialFile, "utf8"));
const work = await mkdtemp(join(tmpdir(), "terrapod-module-smoke-"));
const name = "smoke-" + randomBytes(4).toString("hex");
const version = "1.0.0";
const source = join(work, "source");
await mkdir(source);
const fixture = 'output "result" { value = "terrapod-module-smoke" }\n';
await writeFile(join(source, "main.tf"), fixture);
const run = promisify(execFile);
const headers = role => ({ authorization: `Bearer ${tokens[role]}` });
const request = (path, init) => fetch(new URL(path, origin), { ...init, redirect: "manual" });

const created = await request("/api/v1/registry-modules", {
  method: "POST",
  headers: { ...headers("publisher"), "content-type": "application/vnd.api+json" },
  body: JSON.stringify({ data: { type: "registry-modules", attributes: { name, provider: "fixture", labels: { team: "registry" } } } }),
});
assert.equal(created.status, 201, await created.text());
await run(publisherBinary, ["module", "--host", origin, "--name", name, "--provider", "fixture",
  "--version", version, "--source", source], { env: { ...process.env, TERRAPOD_TOKEN: tokens.publisher } });
const discovery = await request("/.well-known/terraform.json");
assert.equal((await discovery.json())["modules.v1"], "/api/tfe/v2/registry/modules/");
const path = `/api/tfe/v2/registry/modules/default/${name}/fixture/${version}/download`;
assert.equal((await request(path)).status, 401);
assert.equal((await request(path, { headers: headers("outsider") })).status, 404);
const download = await request(path, { headers: headers("reader") });
assert.equal(download.status, 204);
const grant = new URL(download.headers.get("x-terraform-get"));
assert.equal(grant.origin, new URL(origin).origin);
assert.match(download.headers.get("cache-control"), /no-store/);
const unsigned = new URL(grant);
unsigned.search = "";
assert.equal((await fetch(unsigned)).status, 404);
const tampered = new URL(grant);
tampered.searchParams.set("signature", "0".repeat(64));
assert.equal((await fetch(tampered)).status, 404);
const bytes = await fetch(grant);
assert.equal(bytes.status, 200);
const archive = Buffer.from(await bytes.arrayBuffer());
const byteRange = await fetch(grant, { headers: { range: "bytes=0-7" } });
assert.equal(byteRange.status, 206);
assert.deepEqual(Buffer.from(await byteRange.arrayBuffer()), archive.subarray(0, 8));

for (const [index, client] of clients.entries()) {
  const directory = join(work, "client-" + index);
  await mkdir(directory);
  const config = join(directory, "terraform.rc");
  await writeFile(config, `credentials "${host}" { token = "${tokens.reader}" }\n`, { mode: 0o600 });
  await writeFile(join(directory, "main.tf"), `module "fixture" {
  source  = "${host}/default/${name}/fixture"
  version = "${version}"
}\n`);
  const env = { ...process.env, TF_CLI_CONFIG_FILE: config, TF_IN_AUTOMATION: "1", CHECKPOINT_DISABLE: "1",
    TENV_AUTO_INSTALL: "false" };
  await run(client, ["init", "-input=false", "-no-color"], { cwd: directory, env });
  assert.equal(await readFile(join(directory, ".terraform/modules/fixture/main.tf"), "utf8"), fixture);
}
const reserve = await request(`/api/v1/registry-modules/private/default/${name}/fixture/versions`, {
  method: "POST",
  headers: { ...headers("publisher"), "content-type": "application/vnd.api+json" },
  body: JSON.stringify({ data: { type: "registry-module-versions", attributes: { version: "1.0.1" } } }),
});
assert.equal(reserve.status, 201, await reserve.clone().text());
const upload = new URL((await reserve.json()).data.links.upload);
assert.equal(upload.origin, new URL(origin).origin);
const archivePath = join(work, "staged.tar.gz");
const tarOptions = process.platform === "darwin" ? ["--no-xattrs", "--no-acls", "--no-mac-metadata"] : [];
await run("tar", [...tarOptions, "-czf", archivePath, "-C", source, "."], {
  env: { ...process.env, COPYFILE_DISABLE: "1" },
});
const stagedBytes = await readFile(archivePath);
const uploaded = await fetch(upload, { method: "PUT", body: stagedBytes, headers: { "content-type": "application/gzip" } });
assert.ok(uploaded.ok, await uploaded.text());
const staged = await request(path.replace("/1.0.0/", "/1.0.1/"), { headers: headers("reader") });
assert.equal(staged.status, 204);
const stagedGrant = new URL(staged.headers.get("x-terraform-get"));
assert.equal(stagedGrant.origin, new URL(origin).origin);
assert.deepEqual(Buffer.from(await (await fetch(stagedGrant)).arrayBuffer()), stagedBytes);
console.log(JSON.stringify({ module: name, version, bytes: archive.length,
  sha256: createHash("sha256").update(archive).digest("hex"), clients: clients.length, staged: true }));

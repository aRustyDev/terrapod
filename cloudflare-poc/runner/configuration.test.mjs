import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { initializeConfiguration, prepareConfiguration, rejectBackendOverrides, verifyLocalBackend } from "./configuration.mjs";

const run = promisify(execFile);
test("inline configuration receives a local backend override", async () => {
  const root = await mkdtemp(join(tmpdir(), "config-fixture-"));
  try {
    const download = join(root, "download");
    await writeFile(download, 'resource "terraform_data" "test" {}');
    const work = await prepareConfiguration(download, root);
    assert.match(await readFile(join(work, "main.tf"), "utf8"), /terraform_data/);
    assert.match(await readFile(join(work, "zzzz_terrapod_backend_override.tf"), "utf8"), /backend "local"/);
    await mkdir(join(work, ".terraform"));
    await writeFile(join(work, ".terraform", "terraform.tfstate"), JSON.stringify({ backend: { type: "local", config: {} } }));
    await verifyLocalBackend(work);
    await writeFile(join(work, ".terraform", "terraform.tfstate"), JSON.stringify({ backend: { type: "remote" } }));
    await assert.rejects(verifyLocalBackend(work), /must use the local backend/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("working directories cannot escape the configuration tree", async () => {
  const root = await mkdtemp(join(tmpdir(), "config-fixture-"));
  try {
    const download = join(root, "download");
    await writeFile(download, "configuration");
    await assert.rejects(prepareConfiguration(download, root, "../outside"), /Invalid workspace working directory/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("configuration archives honor their nested working directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "config-fixture-"));
  try {
    const input = join(root, "input");
    await mkdir(join(input, "nested"), { recursive: true });
    await writeFile(join(input, "nested", "main.tf"), 'output "fixture" { value = "ok" }');
    const archive = join(root, "download");
    await run("tar", ["-czf", archive, "-C", input, "."]);
    const work = await prepareConfiguration(archive, root, "nested");
    assert.match(await readFile(join(work, "main.tf"), "utf8"), /fixture/);
    assert.match(await readFile(join(work, "zzzz_terrapod_backend_override.tf"), "utf8"), /backend "local"/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("reject backend overrides before init can contact a backend", async () => {
  const root = await mkdtemp(join(tmpdir(), "config-fixture-"));
  try {
    await writeFile(join(root, "zzzzzz_override.tf"), 'terraform { backend "remote" {} }');
    let initCalls = 0;
    await assert.rejects(initializeConfiguration(root, async () => { initCalls++; }), /Backend or cloud overrides/);
    assert.equal(initCalls, 0);
    await rm(join(root, "zzzzzz_override.tf"));
    await writeFile(join(root, "override.tf.json"), JSON.stringify({ terraform: { cloud: { organization: "foreign" } } }));
    await assert.rejects(rejectBackendOverrides(root), /Backend or cloud overrides/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("OpenTofu init never contacts a displaced HTTP backend", { skip: !process.env.TP_TOFU_BIN }, async () => {
  const root = await mkdtemp(join(tmpdir(), "config-fixture-"));
  let requests = 0;
  const server = createServer((_, response) => { requests++; response.writeHead(500).end(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = "http://127.0.0.1:" + server.address().port + "/state";
    const download = join(root, "download");
    await writeFile(download, 'terraform {\n  backend "http" {\n    address = "' + address + '"\n  }\n}\n');
    const work = await prepareConfiguration(download, root);
    await initializeConfiguration(work, () => run(process.env.TP_TOFU_BIN, ["init", "-input=false", "-no-color"], { cwd: work }));
    assert.equal(requests, 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test("OpenTofu init cannot contact cloud or JSON HTTP backends", { skip: !process.env.TP_TOFU_BIN }, async () => {
  let connections = 0;
  const server = createServer((_, response) => response.writeHead(500).end());
  server.on("connection", () => { connections++; });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const authority = "127.0.0.1:" + server.address().port;
  try {
    for (const [filename, contents] of [
      ["main.tf.json", JSON.stringify({ terraform: { backend: { http: { address: "http://" + authority + "/state" } } } })],
      ["main.tf", 'terraform {\n  cloud {\n    hostname = "' + authority + '"\n    organization = "default"\n    workspaces {\n      name = "fixture"\n    }\n  }\n}\n'],
    ]) {
      const root = await mkdtemp(join(tmpdir(), "config-fixture-"));
      try {
        const input = join(root, "input");
        await mkdir(input);
        await writeFile(join(input, filename), contents);
        const archive = join(root, "download");
        await run("tar", ["-czf", archive, "-C", input, "."]);
        const work = await prepareConfiguration(archive, root);
        await initializeConfiguration(work, () => run(process.env.TP_TOFU_BIN, ["init", "-input=false", "-no-color"], { cwd: work }));
        assert.equal(connections, 0, filename + " contacted the original backend");
      } finally { await rm(root, { recursive: true, force: true }); }
    }
  } finally { await new Promise(resolve => server.close(resolve)); }
});

import { spawn, execFile } from "node:child_process";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
const run = promisify(execFile);

async function mcp(binary, host, token, home, calls) {
  const child = spawn(binary, ["--host", host], { env: { PATH: process.env.PATH, HOME: home, TERRAPOD_TOKEN: token }, stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: child.stdout });
  const responses = new Map();
  lines.on("line", line => { try { const msg = JSON.parse(line); responses.get(msg.id)?.(msg); } catch {} });
  let id = 0;
  async function rpc(method, params) {
    const requestId = ++id;
    const result = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("MCP response timed out")), 15000);
      responses.set(requestId, value => { clearTimeout(timeout); responses.delete(requestId); resolve(value); });
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n");
    return result;
  }
  try {
    const init = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fixture-probe", version: "1" } });
    if (init.error) throw new Error("MCP initialization failed");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    return await calls(rpc);
  } finally { child.stdin.end(); child.kill(); lines.close(); }
}

export async function probeClients({ root, host, token, deniedToken, importedID, bin, tofu }) {
  const results = {};
  const call = (rpc, name, args) => rpc("tools/call", { name, arguments: args });
  results.mcp = await mcp(join(bin, "terrapod-mcp"), host, token, root, async rpc => {
    const catalog = await rpc("tools/list", {});
    const names = catalog.result?.tools?.map(tool => tool.name) ?? [];
    const create = await call(rpc, "terrapod_workspace_create", { name: "mcp-probe", engine: "terraform", execution_mode: "local" });
    const list = await call(rpc, "terrapod_workspace_list", { search: "mcp-probe" });
    const read = await call(rpc, "terrapod_workspace_get", { workspace: "mcp-probe" });
    const created = create.result?.structuredContent;
    const listed = list.result?.structuredContent;
    const fetched = read.result?.structuredContent;
    const id = created?.id;
    return { tools: names.sort(), tools_list: ["terrapod_workspace_list", "terrapod_workspace_create", "terrapod_workspace_get"].every(n => names.includes(n)),
      create: Boolean(!create.error && !create.result?.isError && typeof id === "string" && id.startsWith("ws-") && created.name === "mcp-probe" && created.engine === "terraform"),
      list: Boolean(!list.error && !list.result?.isError && Array.isArray(listed?.workspaces) && listed.workspaces.some(ws => ws.id === id && ws.name === "mcp-probe" && ws.engine === "terraform")),
      read: Boolean(!read.error && !read.result?.isError && fetched?.id === id && fetched?.name === "mcp-probe" && fetched?.engine === "terraform") };

  });
  results.mcp.denied = await mcp(join(bin, "terrapod-mcp"), host, deniedToken, root, async rpc => {
    const read = await call(rpc, "terrapod_workspace_get", { workspace: "mcp-probe" });
    const create = await call(rpc, "terrapod_workspace_create", { name: "mcp-denied" });
    return Boolean((read.error || read.result?.isError) && (create.error || create.result?.isError));
  });
  const providerDir = join(root, "provider-probe"), pluginDir = join(providerDir, "plugin");
  const createDir = join(providerDir, "create"), importDir = join(providerDir, "import");
  await Promise.all([mkdir(pluginDir, { recursive: true }), mkdir(createDir, { recursive: true }), mkdir(importDir, { recursive: true })]);
  await copyFile(join(bin, "terraform-provider-terrapod"), join(pluginDir, "terraform-provider-terrapod"));
  const config = join(providerDir, "tofurc");
  await writeFile(config, `provider_installation {\n dev_overrides { "mattrobinsonsre/terrapod" = ${JSON.stringify(pluginDir)} }\n direct {}\n}\n`);
  const source = `terraform {\n required_providers {\n  terrapod = { source = "mattrobinsonsre/terrapod" }\n }\n}\nprovider "terrapod" {}\nresource "terrapod_workspace" "probe" {\n name = "provider-probe"\n execution_mode = "local"\n}\n`;
  await writeFile(join(createDir, "main.tf"), source.replace("provider-probe", "provider-new"));
  await writeFile(join(importDir, "main.tf"), source);
  const env = { PATH: process.env.PATH, HOME: providerDir, TF_CLI_CONFIG_FILE: config, TERRAPOD_HOSTNAME: host, TERRAPOD_TOKEN: token, TF_IN_AUTOMATION: "1", CHECKPOINT_DISABLE: "1" };
  async function command(dir, args) {
    try { const out = await run(tofu, args, { cwd: dir, env, timeout: 30000, maxBuffer: 16 * 1024 * 1024 }); return { ok: true, output: out.stdout }; }
    catch (e) { return { ok: false, output: (e.stdout ?? "") + (e.stderr ?? "") }; }
  }
  function classification(result) {
    if (!result) return "not_attempted";
    if (result.ok) return "passed";
    if (result.output.includes("validation error: Unsupported workspace attribute")) return "unsupported_workspace_attribute";
    if (result.output.includes("Failed to read remote_state_consumers") && result.output.includes("resource not found")) return "missing_remote_state_consumers";
    return "unexpected_failure";
  }
  const schema = await command(createDir, ["providers", "schema", "-json"]);
  let resourceNames = [], dataSourceNames = [];
  if (schema.ok) {
    const [schemas] = Object.values(JSON.parse(schema.output).provider_schemas);
    resourceNames = Object.keys(schemas.resource_schemas).sort();
    dataSourceNames = Object.keys(schemas.data_source_schemas ?? {}).sort();
  }
  const apply = await command(createDir, ["apply", "-auto-approve", "-no-color", "-input=false"]);
  const imported = await command(importDir, ["import", "-no-color", "-input=false", "terrapod_workspace.probe", importedID]);
  const refresh = imported.ok ? await command(importDir, ["plan", "-refresh-only", "-no-color", "-input=false"]) : null;
  let update = null, destroy = null, dataSource = null;
  if (imported.ok) {
    await writeFile(join(importDir, "data.tf"), 'data "terrapod_workspace" "existing" { name = "provider-probe" }\noutput "lookup_id" { value = data.terrapod_workspace.existing.id }\n');
    dataSource = await command(importDir, ["apply", "-auto-approve", "-no-color", "-input=false"]);
    const lookup = await command(importDir, ["output", "-raw", "lookup_id"]);
    if (!lookup.ok || lookup.output.trim() !== importedID) throw new Error("workspace data source returned the wrong ID");
    await writeFile(join(importDir, "data.tf"), "");
    await writeFile(join(importDir, "main.tf"), source.replace("provider-probe", "provider-renamed"));
    update = await command(importDir, ["apply", "-auto-approve", "-no-color", "-input=false"]);
    if (!update.ok) console.log("UPDATE_FAILURE " + update.output);
    const renamed = await fetch(host + "/api/v1/workspaces/" + importedID, { headers: { authorization: "Bearer " + token } });
    if (!renamed.ok || (await renamed.json()).data?.attributes?.name !== "provider-renamed") throw new Error("update did not preserve workspace ID and rename it");
    destroy = await command(importDir, ["destroy", "-auto-approve", "-no-color", "-input=false"]);
  }
  const createdDestroy = apply.ok ? await command(createDir, ["destroy", "-auto-approve", "-no-color", "-input=false"]) : null;
  if (!createdDestroy?.ok) throw new Error("created workspace destroy failed");
  for (const name of ["provider-new", "provider-renamed"]) {
    const list = await fetch(host + "/api/v1/workspaces?search[name]=" + name, { headers: { authorization: "Bearer " + token } });
    if (!list.ok || (await list.json()).data.some(ws => ws.attributes.name === name)) throw new Error("destroy left workspace " + name);
  }
  results.provider = { schema: resourceNames.includes("terrapod_workspace"), resources: resourceNames, data_sources: dataSourceNames, apply: classification(apply), import: classification(imported),
    refresh: classification(refresh), data_source: classification(dataSource), update: classification(update), destroy: classification(destroy) };
  return results;
}

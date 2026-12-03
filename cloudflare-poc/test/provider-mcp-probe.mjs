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
    return { tools_list: ["terrapod_workspace_list", "terrapod_workspace_create", "terrapod_workspace_get"].every(n => names.includes(n)),
      create: !create.error && !create.result?.isError, list: !list.error && !list.result?.isError && JSON.stringify(list).includes("mcp-probe"),
      read: !read.error && !read.result?.isError && JSON.stringify(read).includes("mcp-probe") };
  });
  results.mcp.denied = await mcp(join(bin, "terrapod-mcp"), host, deniedToken, root, async rpc => {
    const read = await call(rpc, "terrapod_workspace_get", { workspace: "mcp-probe" });
    const create = await call(rpc, "terrapod_workspace_create", { name: "mcp-denied" });
    return Boolean((read.error || read.result?.isError) && (create.error || create.result?.isError));
  });
  const providerDir = join(root, "provider-probe"), pluginDir = join(providerDir, "plugin");
  await mkdir(pluginDir, { recursive: true });
  await copyFile(join(bin, "terraform-provider-terrapod"), join(pluginDir, "terraform-provider-terrapod"));
  const config = join(providerDir, "tofurc");
  await writeFile(config, `provider_installation {\n dev_overrides { "mattrobinsonsre/terrapod" = ${JSON.stringify(pluginDir)} }\n direct {}\n}\n`);
  const source = `terraform {\n required_providers {\n  terrapod = { source = "mattrobinsonsre/terrapod" }\n }\n}\nprovider "terrapod" {}\nresource "terrapod_workspace" "probe" {\n name = "provider-probe"\n execution_mode = "local"\n}\n`;
  await writeFile(join(providerDir, "main.tf"), source);
  const env = { PATH: process.env.PATH, HOME: providerDir, TF_CLI_CONFIG_FILE: config, TERRAPOD_HOSTNAME: host, TERRAPOD_TOKEN: token, TF_IN_AUTOMATION: "1", CHECKPOINT_DISABLE: "1" };
  async function command(args) {
    try { const out = await run(tofu, args, { cwd: providerDir, env, timeout: 30000, maxBuffer: 16 * 1024 * 1024 }); return { ok: true, output: out.stdout }; }
    catch (e) { return { ok: false, output: (e.stdout ?? "") + (e.stderr ?? "") }; }
  }
  const schema = await command(["providers", "schema", "-json"]);
  let schemaOK = false; try { schemaOK = Boolean(Object.values(JSON.parse(schema.output).provider_schemas)[0].resource_schemas.terrapod_workspace); } catch {}
  const initialName = "provider-new";
  await writeFile(join(providerDir, "main.tf"), source.replace("provider-probe", initialName));
  const apply = await command(["apply", "-auto-approve", "-no-color", "-input=false"]);
  const detail = result => result.ok ? "" : result.output.replaceAll(token, "[redacted]").replaceAll(host, "[fixture]").replaceAll(importedID, "[workspace-id]").slice(-1000);
  await writeFile(join(providerDir, "main.tf"), source);
  const imported = await command(["import", "-no-color", "-input=false", "terrapod_workspace.probe", importedID]);
  const refresh = imported.ok ? await command(["plan", "-refresh-only", "-no-color", "-input=false", "-detailed-exitcode"]) : null;
  let update = null, destroy = null;
  if (imported.ok) {
    await writeFile(join(providerDir, "main.tf"), source.replace("provider-probe", "provider-renamed"));
    update = await command(["apply", "-auto-approve", "-no-color", "-input=false"]);
    destroy = await command(["destroy", "-auto-approve", "-no-color", "-input=false"]);
  }
  results.provider = { schema: schemaOK, apply: apply.ok, apply_detail: detail(apply), import: imported.ok, import_detail: detail(imported),
    refresh: refresh?.ok ?? null, refresh_detail: refresh ? detail(refresh) : "", update: update?.ok ?? null,
    update_detail: update ? detail(update) : "", destroy: destroy?.ok ?? null, destroy_detail: destroy ? detail(destroy) : "" };
  return results;
}

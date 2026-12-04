import { execFile } from "node:child_process";
import { open, mkdir, readFile, readdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const extractor = fileURLToPath(new URL("./extract.py", import.meta.url));

export async function prepareConfiguration(download, directory, workingDirectory = "") {
  const work = join(directory, "work");
  await mkdir(work, { recursive: true });
  const file = await open(download, "r");
  const magic = Buffer.alloc(2);
  const { bytesRead } = await file.read(magic, 0, 2, 0);
  await file.close();
  if (bytesRead === 2 && magic[0] === 0x1f && magic[1] === 0x8b) {
    await run(process.env.TP_PYTHON_BIN || "python3", [extractor, download, work], { timeout: 300000 });
  } else {
    await rename(download, join(work, "main.tf"));
  }
  if (typeof workingDirectory !== "string" || isAbsolute(workingDirectory) || workingDirectory.split(/[\\/]/).includes("..")) {
    throw new Error("Invalid workspace working directory");
  }
  const root = await realpath(work);
  const target = await realpath(join(root, workingDirectory));
  const inside = relative(root, target);
  if (inside === ".." || inside.startsWith("../") || isAbsolute(inside) || !(await stat(target)).isDirectory()) {
    throw new Error("Workspace working directory escapes configuration");
  }
  await writeFile(join(target, "zzzz_terrapod_backend_override.tf"),
    'terraform {\n  backend "local" {}\n}\n', { mode: 0o600 });
  return target;
}

export async function verifyLocalBackend(directory) {
  const path = join(directory, ".terraform", "terraform.tfstate");
  let backend;
  try { backend = JSON.parse(await readFile(path, "utf8")).backend; }
  catch { throw new Error("Local backend configuration is missing"); }
  if (backend?.type !== "local" || (backend.config?.path != null && backend.config.path !== "terraform.tfstate")) {
    throw new Error("OpenTofu must use the local backend and terraform.tfstate");
  }
}

export async function rejectBackendOverrides(directory) {
  const names = await readdir(directory);
  for (const name of names) {
    if (name === "zzzz_terrapod_backend_override.tf") continue;
    if (!/^(?:override|.*_override)\.tf(?:\.json)?$/.test(name)) continue;
    const contents = await readFile(join(directory, name), "utf8");
    if (name.endsWith(".json")) {
      const document = JSON.parse(contents);
      const blocks = Array.isArray(document.terraform) ? document.terraform : [document.terraform];
      if (blocks.some(block => block && typeof block === "object" && ("backend" in block || "cloud" in block))) {
        throw new Error("Backend or cloud overrides are forbidden in managed runs");
      }
    } else {
      // Override files are merged after normal configuration and can otherwise
      // direct init to contact an external backend before the backstop runs.
      if (/\b(?:backend|cloud)\b/.test(contents)) {
        throw new Error("Backend or cloud overrides are forbidden in managed runs");
      }
    }
  }
}

export async function initializeConfiguration(directory, initialize) {
  await rejectBackendOverrides(directory);
  await initialize();
  await verifyLocalBackend(directory);
}

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";

const exec=promisify(execFile);

// The pinned upstream runner expects the exact TFE configuration tar.gz wire,
// including a directory tree. Use an isolated temporary directory and remove it.
export async function configurationArchive(configuration) {
  if (typeof configuration !== "string" || !configuration.length || Buffer.byteLength(configuration)>1024*1024) {
    throw new Error("Invalid qualification configuration");
  }
  const directory=await mkdtemp(join(tmpdir(),"terrapod-qualification-config-"));
  try {
    await writeFile(join(directory,"main.tf"),configuration,{mode:0o600});
    const {stdout}=await exec("tar",["-czf","-","-C",directory,"main.tf"],{encoding:"buffer",maxBuffer:2*1024*1024});
    return stdout;
  } finally { await rm(directory,{recursive:true,force:true}); }
}

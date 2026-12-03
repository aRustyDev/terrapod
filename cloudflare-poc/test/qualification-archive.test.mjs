import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { test } from "node:test";
import { configurationArchive } from "./qualification-archive.mjs";
const exec=promisify(execFile);
test("qualification configuration is a gzip tar containing the exact main.tf",async()=>{
  const source='resource "terraform_data" "x" { input = "fixture" }\n';
  const archive=await configurationArchive(source);
  assert.deepEqual(archive.subarray(0,2),Buffer.from([0x1f,0x8b]));
  const dir=await mkdtemp(join(tmpdir(),"terrapod-archive-test-"));
  try {
    const path=join(dir,"archive.tgz"); await writeFile(path,archive);
    await exec("tar",["-xzf",path,"-C",dir]);
    assert.equal(await readFile(join(dir,"main.tf"),"utf8"),source);
  } finally {await rm(dir,{recursive:true,force:true});}
});

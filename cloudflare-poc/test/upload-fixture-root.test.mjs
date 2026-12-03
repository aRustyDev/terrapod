import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {lstat, mkdir, rm, symlink, writeFile} from "node:fs/promises";
import {join} from "node:path";
import {test} from "node:test";
import {createUploadFixtureRoot, removeUploadFixtureRoot, validateUploadFixtureRoot} from "./upload-fixture-root.mjs";
import {runQualificationStep} from "../deploy/spectrum-switch-exec.mjs";

async function isolated(f) {
  const prefix="terrapod-qual-"+randomBytes(8).toString("hex");
  const fixture=`/private/tmp/${prefix}-fixture`;
  await mkdir(fixture,{mode:0o700});
  try {await f({prefix,fixture});} finally {await rm(fixture,{recursive:true,force:true});}
}
const absent=async p=>assert.rejects(lstat(p),error=>error.code==="ENOENT");

test("upload root is private, confined, exclusive and removed by its owner",()=>isolated(async({prefix,fixture})=>{
  const owned=await createUploadFixtureRoot(fixture,prefix);
  assert.equal(await validateUploadFixtureRoot(owned.path,prefix),owned.path);
  await assert.rejects(createUploadFixtureRoot(fixture,prefix),error=>error.code==="EEXIST");
  await writeFile(join(owned.path,"dummy-token"),"not-a-real-secret",{mode:0o600});
  await removeUploadFixtureRoot(fixture,prefix,owned);
  await absent(owned.path);
  await assert.rejects(validateUploadFixtureRoot("/private/tmp/unrelated",prefix));
}));

test("a substituted directory or symlink is never removed",()=>isolated(async({prefix,fixture})=>{
  const owned=await createUploadFixtureRoot(fixture,prefix);
  await rm(owned.path,{recursive:true});
  const target=join(fixture,"unrelated");await mkdir(target,{mode:0o700});
  await symlink(target,owned.path);
  await assert.rejects(removeUploadFixtureRoot(fixture,prefix,owned));
  assert.ok((await lstat(target)).isDirectory());
}));

test("hosted step removes the owned upload root after success and failure",()=>isolated(async({prefix,fixture})=>{
  let root;
  const successful=async(_script,_args,env)=>{root=env.TP_UPLOAD_FIXTURE_ROOT;await writeFile(join(root,"synthetic-state"),"dummy");};
  const step={script:"hosted",args:[],check:"stock-boundary"};
  await runQualificationStep(step,"/secrets",fixture,{TP_QUAL_PREFIX:prefix},new AbortController().signal,false,successful);
  await absent(root);
  const failing=async(_script,_args,env)=>{root=env.TP_UPLOAD_FIXTURE_ROOT;await writeFile(join(root,"dummy-token"),"dummy");throw Error("failure")};
  await assert.rejects(runQualificationStep(step,"/secrets",fixture,{TP_QUAL_PREFIX:prefix},new AbortController().signal,false,failing));
  await absent(root);
}));

test("a pre-existing upload root fails before the child or compensation starts",()=>isolated(async({prefix,fixture})=>{
  const owned=await createUploadFixtureRoot(fixture,prefix);
  let invoked=0;
  const runner=async()=>{invoked++;};
  await assert.rejects(runQualificationStep({script:"hosted",args:[],check:"stock-boundary"},"/secrets",fixture,
    {TP_QUAL_PREFIX:prefix},new AbortController().signal,"finish",runner));
  assert.equal(invoked,0);
  assert.ok((await lstat(owned.path)).isDirectory());
  await removeUploadFixtureRoot(fixture,prefix,owned);
}));

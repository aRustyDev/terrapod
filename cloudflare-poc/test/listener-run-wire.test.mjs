import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
const script=await build({entryPoints:["src/listeners.ts"],bundle:true,write:false,format:"esm",platform:"node",target:"es2024"});
const {listenerRunAttributes}=await import("data:text/javascript;base64,"+Buffer.from(script.outputFiles[0].text).toString("base64"));
test("listener wire preserves reviewed run options for unchanged upstream Jobs",()=>{
  const run={status:"planning",workspace_id:"ws-fixture",working_directory:"subdir",plan_only:1,
    targets_json:'["test.a"]',replacements_json:'["test.b"]',is_destroy:1,refresh_only:0,refresh:0};
  const attrs=listenerRunAttributes(run);
  assert.equal(attrs.phase,"plan");assert.equal(attrs["plan-only"],true);assert.equal(attrs["working-directory"],"subdir");
  assert.deepEqual(attrs["target-addrs"],["test.a"]);assert.deepEqual(attrs["replace-addrs"],["test.b"]);
  assert.equal(attrs["is-destroy"],true);assert.equal(attrs["refresh-only"],false);assert.equal(attrs.refresh,false);
  const apply=listenerRunAttributes({...run,status:"applying",plan_only:0,is_destroy:0,refresh_only:1,refresh:1});
  assert.equal(apply.phase,"apply");assert.equal(apply["plan-only"],false);assert.equal(apply["is-destroy"],false);
  assert.equal(apply["refresh-only"],true);assert.equal(apply.refresh,true);
});

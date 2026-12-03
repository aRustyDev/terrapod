import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

const result = await build({ entryPoints: ["deploy/qualification-config.ts"], bundle: true,
  platform: "node", format: "esm", write: false });
const { qualification, qualificationControlProxy, qualificationListenerTTL, primaryDatabase } = await import("data:text/javascript;base64," + Buffer.from(result.outputFiles[0].text).toString("base64"));

test("short listener certificates are restricted to explicit isolated qualification",()=>{
  const prefix=process.env.TP_QUAL_PREFIX, ttl=process.env.TP_QUAL_SHORT_LISTENER_TTL;
  try {
    process.env.TP_QUAL_PREFIX="terrapod-qual-deadbeef";
    delete process.env.TP_QUAL_SHORT_LISTENER_TTL;
    assert.equal(qualificationListenerTTL("poc-isolated-qual"),"3600");
    process.env.TP_QUAL_SHORT_LISTENER_TTL="true";
    assert.equal(qualificationListenerTTL("poc-isolated-qual"),"120");
    for(const mode of ["poc","poc-spectrum","poc-spectrum-sso","poc-scale-qual",undefined]) assert.equal(qualificationListenerTTL(mode),"3600");
  } finally {
    if(prefix===undefined) delete process.env.TP_QUAL_PREFIX; else process.env.TP_QUAL_PREFIX=prefix;
    if(ttl===undefined) delete process.env.TP_QUAL_SHORT_LISTENER_TTL; else process.env.TP_QUAL_SHORT_LISTENER_TTL=ttl;
  }
});

test("isolated qualification requires an exact fresh namespace and matching hostname", () => {
  const previous = process.env.TP_QUAL_PREFIX;
  try {
    for (const invalid of ["", "terrapod-phase1-scale", "terrapod-qual-../../etc", "terrapod-qual-ABCDEF12", "terrapod-qual-deadbeef.evil"]) {
      process.env.TP_QUAL_PREFIX = invalid;
      assert.throws(() => qualification("poc-isolated-qual"));
    }
    process.env.TP_QUAL_PREFIX = "terrapod-qual-deadbeef";
    const expected = { prefix: "terrapod-qual-deadbeef", hostname: "terrapod-qual-deadbeef.example.test" };
    assert.deepEqual(qualification("poc-isolated-qual"), expected);
    assert.deepEqual(qualification("poc-isolated-qual-sso"), expected);
    assert.equal(qualification("poc-spectrum"), undefined);
    assert.equal(qualification("poc-scale-qual"), undefined);
    for (const profile of [undefined,"poc-spectrum","poc-scale","poc-scale-qual","poc-scale-qual-sso"]) {
      assert.equal(qualificationControlProxy(profile),false);
    }
    assert.equal(qualificationControlProxy("poc-isolated-qual"),true);
    assert.equal(qualificationControlProxy("poc-isolated-qual-sso"),true);
  } finally {
    if (previous === undefined) delete process.env.TP_QUAL_PREFIX; else process.env.TP_QUAL_PREFIX = previous;
  }
});

test("primary D1 override requires a unique validated target and never redirects maintenance", () => {
  const previous = process.env.TP_PRIMARY_DATABASE;
  const priorMaintenance = process.env.TP_PRIMARY_MAINTENANCE;
  try {
    delete process.env.TP_PRIMARY_DATABASE;
    delete process.env.TP_PRIMARY_MAINTENANCE;
    assert.equal(primaryDatabase("poc-spectrum"), undefined);
    for (const invalid of ["", "terrapod-poc-control", "terrapod-qual-deadbeef-control", "terrapod-poc-control-cutover-DEADBEEF", "terrapod-poc-control-cutover-deadbeef.evil"]) {
      process.env.TP_PRIMARY_DATABASE = invalid;
      assert.throws(() => primaryDatabase("poc-spectrum"));
    }
    process.env.TP_PRIMARY_DATABASE = "terrapod-poc-control-cutover-deadbeef";
    assert.equal(primaryDatabase("poc-spectrum"), "terrapod-poc-control-cutover-deadbeef");
    assert.equal(primaryDatabase("poc-isolated-qual"), undefined);
    assert.equal(primaryDatabase("poc-spectrum-sso"), undefined);
    process.env.TP_PRIMARY_MAINTENANCE = "true";
    assert.throws(() => primaryDatabase("poc-spectrum"), /maintenance/);
  } finally {
    if (previous === undefined) delete process.env.TP_PRIMARY_DATABASE; else process.env.TP_PRIMARY_DATABASE = previous;
    if (priorMaintenance === undefined) delete process.env.TP_PRIMARY_MAINTENANCE; else process.env.TP_PRIMARY_MAINTENANCE = priorMaintenance;
  }
});

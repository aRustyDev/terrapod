import assert from "node:assert/strict";
import { test } from "node:test";
import control from "../cloudflare.config.ts";
import broker from "../broker/cloudflare.config.ts";
import listenerCA from "../listener-ca/cloudflare.config.ts";
import compute from "../compute/cloudflare.config.ts";
import saml from "../saml-helper/cloudflare.config.ts";

test("private runner settings require an explicit primary opt-in and remain qualified in isolation", () => {
  const keys = ["TP_QUAL_PREFIX", "TP_PRIMARY_PRIVATE_RUNNER", "TP_QUAL_PRIMARY_RUNNER"];
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    process.env.TP_QUAL_PREFIX = "terrapod-qual-deadbeef";
    delete process.env.TP_PRIMARY_PRIVATE_RUNNER;
    delete process.env.TP_QUAL_PRIMARY_RUNNER;
    assert.equal(control({ mode: "poc-spectrum" }).worker.env.PRIMARY_PRIVATE_RUNNER.value, "false");
    assert.equal(compute({ mode: "poc-spectrum" }).worker.env.CONTROL_PROXY_ENABLED.value, "false");
    process.env.TP_PRIMARY_PRIVATE_RUNNER = "true";
    const primary = control({ mode: "poc-spectrum" }).worker.env;
    assert.equal(primary.PRIMARY_PRIVATE_RUNNER.value, "true");
    assert.equal(primary.UPSTREAM_POLICY_DISABLED.value, "false");
    assert.equal(primary.UPSTREAM_CLOUD_IDENTITY_DISABLED.value, "false");
    assert.equal(compute({ mode: "poc-spectrum" }).worker.env.CONTROL_PROXY_ENABLED.value, "true");
    process.env.TP_QUAL_PRIMARY_RUNNER = "true";
    const isolated = control({ mode: "poc-isolated-qual" }).worker.env;
    assert.equal(isolated.PRIMARY_PRIVATE_RUNNER.value, "true");
    assert.equal(isolated.UPSTREAM_POLICY_DISABLED.value, "false");
    assert.equal(isolated.UPSTREAM_CLOUD_IDENTITY_DISABLED.value, "false");
  } finally {
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key];
    }
  }
});

test("deployment profiles bind the helper Workers created by the same profile", () => {
  const previous = process.env.TP_QUAL_PREFIX;
  process.env.TP_QUAL_PREFIX = "terrapod-qual-deadbeef";
  try {
    for (const mode of ["poc", "poc-spectrum", "poc-spectrum-sso", "poc-scale", "poc-scale-sso", "poc-scale-qual", "poc-scale-qual-sso", "poc-isolated-qual", "poc-isolated-qual-sso"]) {
      const api = control({ mode }).worker;
      assert.equal(api.env.BROKER.worker, broker({ mode }).worker.name, `${mode} broker`);
      assert.equal(api.env.LISTENER_CA.worker, listenerCA({ mode }).worker.name, `${mode} listener CA`);
      if (api.env.COMPUTE) assert.equal(api.env.COMPUTE.worker, compute({ mode }).worker.name, `${mode} compute`);
      if (api.env.SAML_HELPER) assert.equal(api.env.SAML_HELPER.worker, saml({ mode }).worker.name, `${mode} SAML helper`);
    }
  } finally {
    if (previous === undefined) delete process.env.TP_QUAL_PREFIX; else process.env.TP_QUAL_PREFIX = previous;
  }
});

test("primary maintenance requires an explicit opt-in and cannot affect qualification profiles", () => {
  const previousPrefix = process.env.TP_QUAL_PREFIX;
  const previousMaintenance = process.env.TP_PRIMARY_MAINTENANCE;
  process.env.TP_QUAL_PREFIX = "terrapod-qual-deadbeef";
  try {
    delete process.env.TP_PRIMARY_MAINTENANCE;
    assert.equal(control({ mode: "poc-spectrum" }).worker.env.MAINTENANCE_MODE.value, "false");
    assert.equal(compute({ mode: "poc-spectrum" }).worker.env.MAINTENANCE_MODE.value, "false");
    process.env.TP_PRIMARY_MAINTENANCE = "true";
    assert.equal(control({ mode: "poc-spectrum" }).worker.env.MAINTENANCE_MODE.value, "true");
    assert.equal(compute({ mode: "poc-spectrum" }).worker.env.MAINTENANCE_MODE.value, "true");
    for (const mode of ["poc", "poc-spectrum-sso", "poc-scale-qual", "poc-isolated-qual", "poc-isolated-qual-sso"]) {
      assert.equal(control({ mode }).worker.env.MAINTENANCE_MODE.value, "false", mode);
      assert.equal(compute({ mode }).worker.env.MAINTENANCE_MODE.value, "false", mode);
    }
  } finally {
    if (previousPrefix === undefined) delete process.env.TP_QUAL_PREFIX; else process.env.TP_QUAL_PREFIX = previousPrefix;
    if (previousMaintenance === undefined) delete process.env.TP_PRIMARY_MAINTENANCE; else process.env.TP_PRIMARY_MAINTENANCE = previousMaintenance;
  }
});

test("primary D1 cutover binding requires a validated explicit target", () => {
  const previousDatabase = process.env.TP_PRIMARY_DATABASE;
  const previousPrefix = process.env.TP_QUAL_PREFIX;
  const previousMaintenance = process.env.TP_PRIMARY_MAINTENANCE;
  try {
    delete process.env.TP_PRIMARY_DATABASE;
    delete process.env.TP_PRIMARY_MAINTENANCE;
    process.env.TP_QUAL_PREFIX = "terrapod-qual-deadbeef";
    assert.equal(control({mode:"poc-spectrum"}).worker.env.DB.name, "terrapod-poc-control");
    process.env.TP_PRIMARY_DATABASE = "terrapod-poc-control-cutover-deadbeef";
    assert.equal(control({mode:"poc-spectrum"}).worker.env.DB.name, "terrapod-poc-control-cutover-deadbeef");
    assert.equal(control({mode:"poc-isolated-qual"}).worker.env.DB.name, "terrapod-qual-deadbeef-control");
    process.env.TP_PRIMARY_MAINTENANCE = "true";
    assert.throws(() => control({mode:"poc-spectrum"}), /maintenance/);
  } finally {
    if (previousDatabase === undefined) delete process.env.TP_PRIMARY_DATABASE; else process.env.TP_PRIMARY_DATABASE = previousDatabase;
    if (previousPrefix === undefined) delete process.env.TP_QUAL_PREFIX; else process.env.TP_QUAL_PREFIX = previousPrefix;
    if (previousMaintenance === undefined) delete process.env.TP_PRIMARY_MAINTENANCE; else process.env.TP_PRIMARY_MAINTENANCE = previousMaintenance;
  }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import control from "../cloudflare.config.ts";
import broker from "../broker/cloudflare.config.ts";
import compute from "../compute/cloudflare.config.ts";

test("only an explicitly named fixture is deployable, with one public Worker", () => {
  process.env.TP_FIXTURE_PREFIX = "terrapod-vcs-deadbeef";
  process.env.TP_WORKERS_SUBDOMAIN = "example";
  for (const config of [control, broker, compute]) {
    for (const mode of [undefined, "poc-spectrum", "production"]) assert.throws(() => config({ mode }));
    const { worker } = config({ mode: "fixture" });
    assert.ok(worker.name.startsWith(process.env.TP_FIXTURE_PREFIX + "-"));
    assert.equal(worker.domains, undefined);
    assert.equal(worker.workersDev, config === control);
  }
  assert.throws(() => control({ mode: "ui-fixture" }));
  process.env.TP_FIXTURE_PREFIX = "terrapod-ui-deadbeef";
  assert.throws(() => control({ mode: "fixture" }));
  const ui = control({ mode: "ui-fixture" }).worker;
  assert.equal(ui.name, "terrapod-ui-deadbeef-control");
  assert.ok("AUTH_PROVIDERS" in ui.env);
  assert.ok("UI_BROWSER_ENABLED" in ui.env);
  assert.ok(!("VCS_FIXTURE" in ui.env));
  for (const config of [broker, compute]) {
    const service = config({ mode: "ui-fixture" }).worker;
    assert.ok(service.name.startsWith("terrapod-ui-deadbeef-"));
    assert.equal(service.workersDev, false);
  }

  process.env.TP_FIXTURE_PREFIX = "terrapod-poc";
  assert.throws(() => control({ mode: "fixture" }));
});

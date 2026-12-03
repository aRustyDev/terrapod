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
  process.env.TP_FIXTURE_CLIENT_COMPAT = "true";
  assert.ok(control({ mode: "fixture" }).worker.env.FIXTURE_TERRAPOD_VERSION);
  delete process.env.TP_FIXTURE_CLIENT_COMPAT;
  assert.equal(control({ mode: "fixture" }).worker.env.FIXTURE_TERRAPOD_VERSION, undefined);
  process.env.TP_FIXTURE_PREFIX = "terrapod-poc";
  assert.throws(() => control({ mode: "fixture" }));
});

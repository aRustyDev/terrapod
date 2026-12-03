import { bindings, defineConfig, exports, triggers } from "cf/config";
import type { StateEvent } from "./src/control";
import { fixtureStack } from "./deploy/fixture-config.ts";

export default defineConfig(({ mode }) => {
  const { prefix, origin, publicOrigin, browser } = fixtureStack(mode);
  const control = prefix + "-control";
  const outbox = prefix + "-state-outbox";
  return { worker: {
    name: control,
    entrypoint: "./src/index.ts",
    compatibilityDate: "2026-12-02",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: true,
    previewUrls: false,
    observability: { enabled: true, redactQueryString: true, traces: { enabled: true } },
    exports: { StateEvents: exports.durableObject({ storage: "sqlite" }), WorkspaceLists: exports.durableObject({ storage: "sqlite" }) },
    triggers: [
      triggers.scheduled({ schedule: "* * * * *" }),
      triggers.queue({ name: outbox, deadLetterQueue: outbox + "-dead" }),
    ],
    env: {
      MAINTENANCE_MODE: bindings.text("false"),
      DB: bindings.d1({ name: control }),
      STATE: bindings.r2({ name: prefix + "-state" }),
      STAGING: bindings.r2({ name: prefix + "-state-staging" }),
      ARTIFACTS: bindings.r2({ name: prefix + "-artifacts" }),
      SECRET_DOCS: bindings.r2({ name: prefix + "-secrets" }),
      BROKER: bindings.worker({ worker: prefix + "-key-broker" }),
      COMPUTE: bindings.worker({ worker: prefix + "-compute" }),
      ...(browser ? {
        UI_BROWSER_ENABLED: bindings.text("true"),
        AUTH_PROVIDERS: bindings.secret(),
      } : {
        VCS_FIXTURE: bindings.worker({ worker: prefix + "-vcs-fixture" }),
        VCS_FIXTURE_KEY: bindings.secret(),
      }),
      FIXTURE_HTTP_TRANSFERS: bindings.text("true"),
      LOCAL_STAGING: bindings.text("true"),
      STATE_EVENTS: bindings.durableObject({ worker: control, exportName: "StateEvents" }),
      WORKSPACE_LISTS: bindings.durableObject({ worker: control, exportName: "WorkspaceLists" }),
      OUTBOX: bindings.queue<StateEvent>({ name: outbox }),
      ADMIN_TOKEN: bindings.secret(),
      TRANSFER_TOKEN: bindings.secret(),
      RUNNER_TOKEN: bindings.secret(),
      GRANT_SIGNING_KEY: bindings.secret(),
      PUBLIC_URL: bindings.text(publicOrigin),
      TRANSFER_URL: bindings.text(origin),
      CONFIG_TRANSFER_URL: bindings.text(origin),
      UPSTREAM_RUNNER_ENABLED: bindings.text("true"),
      PRIMARY_PRIVATE_RUNNER: bindings.text("false"),
      UPSTREAM_POLICY_DISABLED: bindings.text("true"),
      UPSTREAM_CLOUD_IDENTITY_DISABLED: bindings.text("true"),
      OPERATOR_STATE_GATEWAY_ENABLED: bindings.text("true"),
      UPSTREAM_ARTIFACT_GATEWAY_ENABLED: bindings.text("true"),
    },
  } };
});

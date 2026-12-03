import { bindings, defineConfig, exports, triggers } from "cf/config";
import { sopsFixture } from "./deploy/sops-fixture-config.ts";
import type { StateEvent } from "./src/control";
import { primaryDatabase, qualification } from "./deploy/qualification-config.ts";

export default defineConfig(({ mode }) => {
  const fixture = sopsFixture(mode);
  const ansibleFixture = mode === "poc-ansible-fixture";
  const isolated = qualification(mode);
  const primaryPrivateRunner = mode === "poc-spectrum" && process.env.TP_PRIMARY_PRIVATE_RUNNER === "true";
  const qualifyPrimaryOptIn = Boolean(isolated) && process.env.TP_QUAL_PRIMARY_RUNNER === "true";
  const qualify = mode === "poc-scale-qual" || mode === "poc-scale-qual-sso" || Boolean(isolated);
  const scale = mode === "poc-scale" || mode === "poc-scale-sso" || qualify;
  const hostedCompute = mode === "poc-spectrum" || mode === "poc-spectrum-sso";
  const sso = mode === "poc-scale-sso" || mode === "poc-scale-qual-sso" || mode === "poc-isolated-qual-sso" || mode === "poc-spectrum-sso";
  const poc = mode === "poc" || hostedCompute || scale;
  const prefix = fixture?.prefix ?? isolated?.prefix ?? (scale ? "terrapod-phase1-scale" : poc ? "terrapod-poc" : "terrapod");
  const control = prefix + "-control";
  const outbox = prefix + "-state-outbox";
  return { worker: {
    name: control,
    entrypoint: fixture ? "./src/sops-fixture-control.ts" : "./src/index.ts",
    compatibilityDate: "2026-12-02",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: Boolean(fixture),
    previewUrls: false,
    ...(poc ? { domains: [isolated?.hostname ?? (scale ? "terrapod-scale.example.test" : "terrapod-poc.example.test")] } : {}),
    observability: { enabled: true, redactQueryString: true, traces: { enabled: true } },
    exports: { StateEvents: exports.durableObject({ storage: "sqlite" }), WorkspaceLists: exports.durableObject({ storage: "sqlite" }) },
    triggers: [
      triggers.scheduled({ schedule: "* * * * *" }),
      triggers.queue({ name: outbox, deadLetterQueue: outbox + "-dead" }),
    ],
    env: {
      MAINTENANCE_MODE: bindings.text(mode === "poc-spectrum" && process.env.TP_PRIMARY_MAINTENANCE === "true" ? "true" : "false"),
      DB: bindings.d1({ name: primaryDatabase(mode) ?? control }),
      STATE: bindings.r2({ name: prefix + "-state" }),
      STAGING: bindings.r2({ name: prefix + "-state-staging" }),
      ARTIFACTS: bindings.r2({ name: prefix + "-artifacts" }),
      SECRET_DOCS: bindings.r2({ name: prefix + "-secrets" }),
      BROKER: bindings.worker({ worker: prefix + "-key-broker" }),
      ...(!fixture ? { LISTENER_CA: bindings.worker({ worker: prefix + "-listener-ca" }) } : {}),
      ...(sso ? { AUTH_PROVIDERS: bindings.secret(), SAML_HELPER: bindings.worker({ worker: prefix + "-saml-helper" }) } : {}),
      ...(hostedCompute || scale || fixture ? { COMPUTE: bindings.worker({ worker: prefix + "-compute" }) } : {}),
      STATE_EVENTS: bindings.durableObject({ worker: control, exportName: "StateEvents" }),
      WORKSPACE_LISTS: bindings.durableObject({ worker: control, exportName: "WorkspaceLists" }),
      OUTBOX: bindings.queue<StateEvent>({ name: outbox }),
      ...(ansibleFixture ? { ANSIBLE_CONFIGURE_ENABLED: bindings.text("true"), CONFIGURE_PRIVATE_LEASE_SECONDS: bindings.text("20"), CONFIGURE_RUNNER_TOKEN: bindings.secret(), CONFIGURE_LISTENER_TOKEN: bindings.secret() } : {}),
      ADMIN_TOKEN: bindings.secret(),
      TRANSFER_TOKEN: bindings.secret(),
      RUNNER_TOKEN: bindings.secret(),
      GRANT_SIGNING_KEY: bindings.secret(),
      ...(fixture ? {
        PUBLIC_URL: bindings.text(fixture.origin),
        TRANSFER_URL: bindings.text(fixture.origin),
        CONFIG_TRANSFER_URL: bindings.text(fixture.origin),
        LOCAL_STAGING: bindings.text("true"),
      } : {
        R2_ACCOUNT_ID: bindings.secret(),
        R2_STAGING_BUCKET: bindings.text(prefix + "-state-staging"),
        R2_STAGING_ACCESS_KEY_ID: bindings.secret(),
        R2_STAGING_SECRET_ACCESS_KEY: bindings.secret(),
        ...(qualify && process.env.TP_USE_TEMPORARY_R2 === "true" ? { R2_STAGING_SESSION_TOKEN: bindings.secret() } : {}),
        PUBLIC_URL: bindings.secret(),
        TRANSFER_URL: bindings.secret(),
        CONFIG_TRANSFER_URL: bindings.secret(),
      }),
      ...(qualify ? { QUALIFICATION_CHALLENGE_KEY: bindings.secret() } : {}),
      UPSTREAM_RUNNER_ENABLED: bindings.text(qualify || primaryPrivateRunner ? "true" : "false"),
      PRIMARY_PRIVATE_RUNNER: bindings.text(primaryPrivateRunner || qualifyPrimaryOptIn ? "true" : "false"),
      UPSTREAM_POLICY_DISABLED: bindings.text(isolated && !qualifyPrimaryOptIn ? "true" : "false"),
      UPSTREAM_CLOUD_IDENTITY_DISABLED: bindings.text(isolated && !qualifyPrimaryOptIn ? "true" : "false"),
      OPERATOR_STATE_GATEWAY_ENABLED: bindings.text(qualify || primaryPrivateRunner ? "true" : "false"),
      UPSTREAM_ARTIFACT_GATEWAY_ENABLED: bindings.text(qualify || primaryPrivateRunner ? "true" : "false"),
    },
  } };
});

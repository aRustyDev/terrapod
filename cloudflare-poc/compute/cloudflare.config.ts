import { bindings, defineConfig, defineContainer, exports } from "cf/config";
import { sopsFixture } from "../deploy/sops-fixture-config.ts";
import { qualification, qualificationControlProxy } from "../deploy/qualification-config.ts";

export default defineConfig(({ mode }) => {
const fixture = sopsFixture(mode);
const ansibleFixture = mode === "poc-ansible-fixture";
const isolated = qualification(mode);
const primaryPrivateRunner = mode === "poc-spectrum" && process.env.TP_PRIMARY_PRIVATE_RUNNER === "true";
const qualify = mode === "poc-scale-qual" || mode === "poc-scale-qual-sso" || Boolean(isolated);
const scale = mode === "poc-scale" || mode === "poc-scale-sso" || qualify;
const prefix = fixture?.prefix ?? isolated?.prefix ?? (scale ? "terrapod-phase1-scale" : "terrapod-poc");
const name = prefix + "-compute";
const gateway = defineContainer({
  name: prefix + "-gateway",
  image: { dockerfile: "../transfer/Dockerfile" },
  instanceType: "standard-1",
  maxInstances: 1,
});
const runner = defineContainer({
  name: prefix + "-runner",
  image: { dockerfile: "../runner/Dockerfile" },
  instanceType: "standard-1",
  maxInstances: 4,
});

const configure = defineContainer({ name: prefix + "-configure", image: { dockerfile: "../ansible-runner/Dockerfile" }, instanceType: "standard-1", maxInstances: 4 });

return {
  containers: ansibleFixture ? [configure] : [gateway, runner],
  worker: {
    name,
    entrypoint: "../src/compute.ts",
    compatibilityDate: "2026-12-02",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: false,
    previewUrls: false,
    observability: { enabled: true, redactQueryString: true, traces: { enabled: true } },
    exports: {
      ...(!ansibleFixture ? (fixture ? { FixtureGateway: exports.durableObject({ storage: "sqlite", container: gateway }) } :
        { GatewayContainer: exports.durableObject({ storage: "sqlite", container: gateway }) }) : {}),
      ...(ansibleFixture ? { ConfigureContainer: exports.durableObject({ storage: "sqlite", container: configure }) } :
        { RunnerContainer: exports.durableObject({ storage: "sqlite", container: runner }) }),
    },
    env: {
      MAINTENANCE_MODE: bindings.text(mode === "poc-spectrum" && process.env.TP_PRIMARY_MAINTENANCE === "true" ? "true" : "false"),
      ...(!ansibleFixture ? (fixture ? { FIXTURE_GATEWAY: bindings.durableObject({ worker: name, exportName: "FixtureGateway" }) } :
        { GATEWAY: bindings.durableObject({ worker: name, exportName: "GatewayContainer" }) }) : {}),
      ...(ansibleFixture ? { CONFIGURE: bindings.durableObject({ worker: name, exportName: "ConfigureContainer" }), CONFIGURE_RUNNER_TOKEN: bindings.secret() } :
        { RUNNER: bindings.durableObject({ worker: name, exportName: "RunnerContainer" }) }),
      CONTROL_URL: bindings.text(fixture?.origin ?? ("https://" + (isolated?.hostname ?? (scale ? "terrapod-scale.example.test" : "terrapod-poc.example.test")))),
      OPERATOR_STATE_ENABLED: bindings.text(qualify || primaryPrivateRunner ? "true" : "false"),
      UPSTREAM_ARTIFACTS_ENABLED: bindings.text(qualify || primaryPrivateRunner ? "true" : "false"),
      CONTROL_PROXY_ENABLED: bindings.text(qualificationControlProxy(mode) || primaryPrivateRunner ? "true" : "false"),
      TRANSFER_TOKEN: bindings.secret(),
      RUNNER_TOKEN: bindings.secret(),
      ...(!fixture ? { TLS_CERT_PEM: bindings.secret(), TLS_KEY_PEM: bindings.secret() } : {}),
    },
  },
};
});

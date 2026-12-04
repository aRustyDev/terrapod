import { bindings, defineConfig, defineContainer, exports } from "cf/config";
import { fixtureStack } from "../deploy/fixture-config.ts";

export default defineConfig(({ mode }) => {
const { prefix, origin } = fixtureStack(mode);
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
  maxInstances: 1,
});

return {
  containers: [gateway, runner],
  worker: {
    name,
    entrypoint: "../src/compute.ts",
    compatibilityDate: "2026-12-02",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: false,
    previewUrls: false,
    observability: { enabled: true, redactQueryString: true, traces: { enabled: true } },
    exports: {
      GatewayContainer: exports.durableObject({ storage: "sqlite", container: gateway }),
      RunnerContainer: exports.durableObject({ storage: "sqlite", container: runner }),
    },
    env: {
      MAINTENANCE_MODE: bindings.text("false"),
      GATEWAY: bindings.durableObject({ worker: name, exportName: "GatewayContainer" }),
      RUNNER: bindings.durableObject({ worker: name, exportName: "RunnerContainer" }),
      CONTROL_URL: bindings.text(origin),
      TRANSFER_URL: bindings.text(origin),
      OPERATOR_STATE_ENABLED: bindings.text("true"),
      UPSTREAM_ARTIFACTS_ENABLED: bindings.text("true"),
      CONTROL_PROXY_ENABLED: bindings.text("false"),
      TRANSFER_TOKEN: bindings.secret(),
      RUNNER_TOKEN: bindings.secret(),
      FIXTURE_HTTP_TRANSFERS: bindings.text("true"),
    },
  },
};
});

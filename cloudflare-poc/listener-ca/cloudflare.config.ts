import { bindings, defineConfig, defineContainer, exports } from "cf/config";
import { fixtureStack } from "../deploy/fixture-config.ts";

export default defineConfig(({ mode }) => {
  const { prefix } = fixtureStack(mode);
  const name = prefix + "-listener-ca";
  const signer = defineContainer({ name: prefix + "-listener-signer", image: { dockerfile: "./Dockerfile" },
    instanceType: "lite", maxInstances: 1 });
  return { containers: [signer], worker: {
    name, entrypoint: "../src/listener-ca.ts", compatibilityDate: "2026-12-02",
    compatibilityFlags: ["nodejs_compat"], workersDev: false, previewUrls: false,
    observability: { enabled: true, redactQueryString: true, traces: { enabled: true } },
    exports: { ListenerSigner: exports.durableObject({ storage: "sqlite", container: signer }) },
    env: { SIGNER: bindings.durableObject({ worker: name, exportName: "ListenerSigner" }),
      LISTENER_CA_CERT: bindings.secret(), LISTENER_CA_KEY: bindings.secret(),
      LISTENER_CA_TTL_SECONDS: bindings.text("3600") },
  } };
});

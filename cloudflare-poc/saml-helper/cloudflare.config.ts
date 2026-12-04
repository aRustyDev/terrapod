import { bindings, defineConfig, defineContainer, exports } from "cf/config";
import { fixtureStack } from "../deploy/fixture-config.ts";

export default defineConfig(({ mode }) => {
  const name = fixtureStack(mode).prefix + "-saml-helper";
  const helper = defineContainer({ name, image: { dockerfile: "./Dockerfile" }, instanceType: "standard-1", maxInstances: 2 });
  return {
    containers: [helper],
    worker: {
      name, entrypoint: "./worker.ts", compatibilityDate: "2026-12-02",
      compatibilityFlags: ["nodejs_compat"], workersDev: false, previewUrls: false,
      exports: { SamlContainer: exports.durableObject({ storage: "sqlite", container: helper }) },
      env: { SAMLPOD: bindings.durableObject({ worker: name, exportName: "SamlContainer" }) },
    },
  };
});

import { bindings, defineConfig, defineContainer, exports } from "cf/config";
import { sopsFixture } from "../deploy/sops-fixture-config.ts";
import { qualification } from "../deploy/qualification-config.ts";

export default defineConfig(({ mode }) => {
  const prefix = sopsFixture(mode)?.prefix ?? qualification(mode)?.prefix ?? (["poc-scale", "poc-scale-sso", "poc-scale-qual", "poc-scale-qual-sso"].includes(mode ?? "") ? "terrapod-phase1-scale" : ["poc", "poc-spectrum", "poc-spectrum-sso"].includes(mode ?? "") ? "terrapod-poc" : "terrapod");
  const worker = prefix + "-key-broker";
  const sops = defineContainer({
    name: prefix + "-sops-helper",
    image: { dockerfile: "./sops-helper/Dockerfile" },
    instanceType: "lite",
    maxInstances: 1,
  });

  return { containers: [sops], worker: {
    name: worker,
    entrypoint: "../src/broker.ts",
    compatibilityDate: "2026-12-02",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: false,
    previewUrls: false,
    observability: { enabled: true, redactQueryString: true, traces: { enabled: true } },
    exports: { SopsNative: exports.durableObject({ storage: "sqlite", container: sops }) },
    env: {
      ENCRYPTION_ROOT: bindings.secret(),
      SOPS_CONTAINER: bindings.durableObject({ worker, exportName: "SopsNative" }),
    },
  } };
});

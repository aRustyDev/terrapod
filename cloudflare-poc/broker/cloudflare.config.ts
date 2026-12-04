import { bindings, defineConfig } from "cf/config";
import { fixtureStack } from "../deploy/fixture-config.ts";

export default defineConfig(({ mode }) => {
  const { prefix } = fixtureStack(mode);
  const worker = prefix + "-key-broker";
  return { worker: {
    name: worker,
    entrypoint: "../src/broker.ts",
    compatibilityDate: "2026-12-02",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: false,
    previewUrls: false,
    observability: { enabled: true, redactQueryString: true, traces: { enabled: true } },
    env: {
      ENCRYPTION_ROOT: bindings.secret(),
    },
  } };
});

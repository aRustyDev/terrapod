import { bindings, defineConfig } from "cf/config";

export default defineConfig(({ mode }) => {
  const prefix = process.env.TP_FIXTURE_PREFIX ?? "";
  if (mode !== "fixture" || !/^terrapod-ui-[a-f0-9]{8,12}$/.test(prefix)) {
    throw new Error("UI deployment requires --mode fixture and TP_FIXTURE_PREFIX=terrapod-ui-<8-12 hex>");
  }
  return { worker: {
    name: `${prefix}-web`,
    entrypoint: "./worker.ts",
    compatibilityDate: "2026-12-02",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: true,
    previewUrls: false,
    assets: { htmlHandling: "none", notFoundHandling: "none", runWorkerFirst: ["/*", "!/_next/static/*", "!/*/_next/static/*"] },
    env: { ASSETS: bindings.assets(), CONTROL: bindings.worker({ worker: `${prefix}-control` }) },
  } };
});

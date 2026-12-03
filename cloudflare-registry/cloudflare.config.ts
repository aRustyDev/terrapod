import { bindings, defineConfig } from "cf/config";

export default defineConfig(({ mode }) => {
  const local = mode === "development" || mode === "test";
  const prefix = local ? "terrapod-registry-local" : process.env.TP_REGISTRY_FIXTURE;
  if (!prefix || !/^terrapod-registry-[a-f0-9]{12,20}$/.test(prefix) && !local) {
    throw new Error("TP_REGISTRY_FIXTURE must identify an isolated registry deployment");
  }
  return { worker: {
    name: prefix,
    entrypoint: "./src/index.ts",
    compatibilityDate: local ? "2026-11-25" : "2026-12-03",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: true,
    previewUrls: false,
    observability: { enabled: true, redactQueryString: true, traces: { enabled: true } },
    env: {
      DB: bindings.d1({ name: prefix }),
      ARTIFACTS: bindings.r2({ name: `${prefix}-artifacts` }),
      STAGING: bindings.r2({ name: `${prefix}-staging` }),
      AUTH_TOKENS: bindings.secret(),
      GRANT_KEY: bindings.secret(),
      CACHE_ONLY: bindings.text(process.env.TP_REGISTRY_CACHE_ONLY === "false" ? "false" : "true"),
    },
  } };
});

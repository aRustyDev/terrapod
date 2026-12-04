import { bindings, defineConfig } from "cf/config";

export default defineConfig(({ mode }) => {
  const local = mode === "development" || mode === "test";
  const prefix = local ? "terrapod-registry-local" : process.env.TP_REGISTRY_FIXTURE;
  if (!prefix || !/^terrapod-registry-[a-f0-9]{12,20}$/.test(prefix) && !local) {
    throw new Error("TP_REGISTRY_FIXTURE must identify an isolated registry deployment");
  }
  const databaseId = local ? undefined : process.env.TP_REGISTRY_D1_ID;
  if (!local && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(databaseId ?? "")) {
    throw new Error("TP_REGISTRY_D1_ID must identify the isolated registry database");
  }
  return { worker: {
    name: prefix,
    entrypoint: "./src/index.ts",
    compatibilityDate: local ? "2026-11-25" : "2026-12-03",
    compatibilityFlags: ["nodejs_compat", "enable_ctx_exports"],
    workersDev: true,
    previewUrls: false,
    observability: { enabled: true, redactQueryString: true, traces: { enabled: true } },
    env: {
      DB: bindings.d1({ name: prefix, id: databaseId }),
      ARTIFACTS: bindings.r2({ name: `${prefix}-artifacts` }),
      STAGING: bindings.r2({ name: `${prefix}-staging` }),
      AUTH_TOKENS: bindings.secret(),
      GRANT_KEY: bindings.secret(),
      CACHE_ONLY: bindings.text(process.env.TP_REGISTRY_CACHE_ONLY === "false" ? "false" : "true"),
      UPSTREAMS: bindings.text(process.env.TP_REGISTRY_UPSTREAMS ?? ""),
      OCI_ATTESTATION_POLICIES: bindings.text(process.env.TP_REGISTRY_OCI_ATTESTATION_POLICIES ?? "{}"),
      OCI_UPSTREAMS: bindings.text(process.env.TP_REGISTRY_OCI_UPSTREAMS ?? ""),
      ...(process.env.TP_REGISTRY_OCI_MIRROR_TAG_TTL_SECONDS === undefined ? {} : {
        OCI_MIRROR_TAG_TTL_SECONDS: bindings.text(process.env.TP_REGISTRY_OCI_MIRROR_TAG_TTL_SECONDS),
      }),
      ...(process.env.TP_REGISTRY_OCI_AUTH_ENABLED === "true" ? { OCI_UPSTREAM_AUTH: bindings.secret() } : {}),
      BLOCK_UPSTREAM: bindings.text(process.env.TP_REGISTRY_BLOCK_UPSTREAM === "true" ? "true" : "false"),
    },
  } };
});

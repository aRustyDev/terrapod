import { bindings, defineConfig } from "cf/config";
const prefix = process.env.TP_RECOVERY_PREFIX ?? "";
if (!/^terrapod-recovery-[a-f0-9]{12}$/.test(prefix)) throw new Error("Invalid fixture prefix");
export default defineConfig({ worker: {
  name: `${prefix}-component`, entrypoint: "./worker.mjs", compatibilityDate: "2026-12-02",
  workersDev: true, previewUrls: false,
  observability: { enabled: true, traces: { enabled: true } },
  env: { SOURCE: bindings.d1({ name: `${prefix}-source` }), TARGET: bindings.d1({ name: `${prefix}-target` }),
    OBJECTS: bindings.r2({ name: `${prefix}-state` }), TOKEN: bindings.secret() },
} });

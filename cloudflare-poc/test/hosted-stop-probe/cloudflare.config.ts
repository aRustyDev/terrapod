import { bindings, defineConfig } from "cf/config";

export default defineConfig(() => {
  const prefix = process.env.TP_QUAL_PREFIX ?? "";
  if (!/^terrapod-qual-[a-f0-9]{8,20}$/.test(prefix)) throw new Error("Disposable qualification prefix required");
  return { worker: {
    name: prefix + "-stop-probe",
    entrypoint: "./worker.ts",
    compatibilityDate: "2026-12-02",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: false,
    previewUrls: false,
    domains: [prefix + "-stop-probe.example.test"],
    env: {
      COMPUTE: bindings.worker({ worker: prefix + "-compute" }),
      RUNNER: bindings.durableObject({ worker: prefix + "-compute", exportName: "RunnerContainer" }),
      PROBE_TOKEN: bindings.secret(),
    },
  } };
});

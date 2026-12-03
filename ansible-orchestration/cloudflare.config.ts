import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig(({ mode }) => {
  const name = process.env.TP_ANSIBLE_FIXTURE ?? "terrapod-ansible-qual-local";
  if (mode === "hosted" && !/^terrapod-ansible-qual-[a-f0-9]{12}$/.test(name)) {
    throw new Error("Hosted deployment requires a unique TP_ANSIBLE_FIXTURE name");
  }
  return { worker: {
    name,
    entrypoint: "./src/worker.ts",
    compatibilityDate: "2026-12-03",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: true,
    previewUrls: false,
    triggers: [triggers.scheduled({ schedule: "* * * * *" })],
    observability: { enabled: true, redactQueryString: true, traces: { enabled: true } },
    env: {
      DB: bindings.d1({ name }),
      ARTIFACTS: bindings.r2({ name: name + "-artifacts" }),
      FIXTURE_CREDENTIALS: bindings.secret(),
    },
  } };
});

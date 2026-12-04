import { bindings, defineConfig, defineContainer, exports, triggers } from "cf/config";

export default defineConfig(({ mode }) => {
  const name = process.env.TP_ANSIBLE_FIXTURE ?? "terrapod-ansible-qual-local";
  if (mode === "hosted" && !/^terrapod-ansible-qual-[a-f0-9]{12}$/.test(name)) {
    throw new Error("Hosted deployment requires a unique TP_ANSIBLE_FIXTURE name");
  }
  const native = mode === "container";
  const image = process.env.TP_ANSIBLE_NATIVE_IMAGE;
  const origin = process.env.TP_ANSIBLE_NATIVE_ORIGIN;
  if (native && (!/^terrapod-ansible-container-[a-f0-9]{12}$/.test(name) ||
      !image?.match(/^registry\.cloudflare\.com\/.+@sha256:[a-f0-9]{64}$/) ||
      !origin?.startsWith("https://" + name + ".") || !origin.endsWith(".workers.dev"))) {
    throw new Error("Container mode requires the isolated fixture name, pinned image, and matching Workers origin");
  }
  const app = native ? defineContainer({ name: name + "-runner", image: { reference: image! }, instanceType: "standard-1", maxInstances: 1 }) : null;
  return { ...(app ? { containers: [app] } : {}), worker: {
    name,
    entrypoint: app ? "./src/native-worker.ts" : "./src/worker.ts",
    ...(app ? { exports: { NativeRunner: exports.durableObject({ storage: "sqlite", container: app }) } } : {}),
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
      ...(process.env.TP_ANSIBLE_AUTH_MODE ? { ANSIBLE_AUTH_MODE: bindings.text(process.env.TP_ANSIBLE_AUTH_MODE) } : {}),
      ...(app ? {
        NATIVE_INPUTS: bindings.secret(),
        NATIVE_IMAGE: bindings.text(image!),
        NATIVE_ORIGIN: bindings.text(origin!),
        NATIVE_RUNNER: bindings.durableObject({ worker: name, exportName: "NativeRunner" }),
      } : {}),
    },
  } };
});

import { bindings, defineConfig } from "cf/config";

const source = process.env.TP_RECOVERY_SOURCE ?? "";
const target = process.env.TP_RECOVERY_TARGET ?? "";
const operator = process.env.TP_RECOVERY_PREFIX ?? "";
const prefix = /^terrapod-recovery-[a-f0-9]{12}$/;
if ([source, target, operator].some(value => !prefix.test(value)) ||
    new Set([source, target, operator]).size !== 3) {
  throw new Error("Expected three distinct recovery fixture prefixes");
}
const workspace = process.env.TP_RECOVERY_WORKSPACE ?? "";
if (!/^ws-[a-f0-9-]{36}$/.test(workspace)) throw new Error("Invalid recovery workspace");
const sourceId = process.env.TP_RECOVERY_SOURCE_D1 ?? "";
const targetId = process.env.TP_RECOVERY_TARGET_D1 ?? "";
const authorityId = process.env.TP_RECOVERY_AUTHORITY_D1 ?? "";
if ([sourceId, targetId, authorityId].some(value => !/^[a-f0-9-]{36}$/.test(value)) ||
    new Set([sourceId, targetId, authorityId]).size !== 3) {
  throw new Error("Expected three distinct recovery fixture D1 IDs");
}

export default defineConfig({
  worker: {
    name: operator + "-warm",
    entrypoint: "../warm-worker.mjs",
    compatibilityDate: "2026-12-02",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: true,
    previewUrls: false,
    observability: { enabled: true, redactQueryString: true, traces: { enabled: true } },
    env: {
      SOURCE: bindings.d1({ name: source + "-control", id: sourceId }),
      TARGET: bindings.d1({ name: target + "-control", id: targetId }),
      AUTHORITY: bindings.d1({ name: operator + "-authority", id: authorityId }),
      SOURCE_STATE: bindings.r2({ name: source + "-state" }),
      TARGET_STATE: bindings.r2({ name: target + "-state" }),
      BROKER: bindings.worker({ worker: target + "-broker" }),
      TOKEN: bindings.secret(),
      FIXTURE_WORKSPACE: bindings.text(workspace),
      FIXTURE_NAME: bindings.text(source.replace("terrapod-", "")),
    },
  },
});

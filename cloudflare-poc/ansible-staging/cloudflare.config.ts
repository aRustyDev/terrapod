import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig(() => {
  const prefix = process.env.TP_ANSIBLE_STAGING_PREFIX;
  if (!prefix || !/^terrapod-ansible-staging-[a-f0-9]{12}$/.test(prefix)) {
    throw new Error("Set TP_ANSIBLE_STAGING_PREFIX to the isolated staging prefix");
  }
  const database = process.env.TP_ANSIBLE_STAGING_D1;
  if (!database || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(database)) {
    throw new Error("Set TP_ANSIBLE_STAGING_D1 to the dedicated staging database ID");
  }
  return {
    worker: {
      name: `${prefix}-control`,
      entrypoint: "../src/configure-staging.ts",
      compatibilityDate: "2026-11-25",
      compatibilityFlags: ["nodejs_compat"],
      workersDev: true,
      previewUrls: false,
      triggers: [triggers.scheduled({ schedule: "* * * * *" })],
      observability: { enabled: true, redactQueryString: true, traces: { enabled: true } },
      env: {
        DB: bindings.d1({ id: database, name: `${prefix}-control` }),
        ARTIFACTS: bindings.r2({ name: `${prefix}-artifacts` }),
        CONFIGURE_POOL_ID: bindings.text("staging-private"),
        CONFIGURE_POOL_TOKEN: bindings.secret(),
        CONFIGURE_STAGING_TOKEN: bindings.secret(),
      },
    },
  };
});

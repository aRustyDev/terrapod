import { defineConfig } from 'cf/config';
export default defineConfig(() => {
  const prefix = process.env.TP_FIXTURE_PREFIX;
  if (!prefix || !/^terrapod-vcs-[0-9a-f]{8,12}$/.test(prefix)) throw new Error('TP_FIXTURE_PREFIX must identify an isolated terrapod-vcs- fixture');
  return {worker:{name:prefix+'-vcs-fixture',entrypoint:'../src/vcs-fixture-worker.ts',compatibilityDate:'2026-12-02',workersDev:false,previewUrls:false}};
});

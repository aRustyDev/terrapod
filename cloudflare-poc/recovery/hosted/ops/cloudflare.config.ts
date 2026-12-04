import { bindings, defineConfig } from 'cf/config';
const prefix = process.env.TP_RECOVERY_PREFIX ?? '';
const gate = process.env.TP_RECOVERY_SOURCE_READ_GATE ?? 'false';
if (!['true','false'].includes(gate)) throw new Error('Invalid source read gate');
if (!/^terrapod-recovery-[a-f0-9]{12}$/.test(prefix)) throw new Error('Invalid fixture prefix');
export default defineConfig({ worker: { name: `${prefix}-ops`, entrypoint:'../ops-worker.mjs', compatibilityDate:'2026-12-02', workersDev:true, previewUrls:false,
  observability:{enabled:true,traces:{enabled:true}}, env:{DB:bindings.d1({name:`${prefix}-control`}),STATE:bindings.r2({name:`${prefix}-state`}),ARTIFACTS:bindings.r2({name:`${prefix}-artifacts`}),BROKER:bindings.worker({worker:`${prefix}-broker`}),TOKEN:bindings.secret(),SOURCE_READ_GATE:bindings.text(gate)} } });

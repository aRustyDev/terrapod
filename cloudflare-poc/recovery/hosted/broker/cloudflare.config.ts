import { bindings, defineConfig } from 'cf/config';
const prefix = process.env.TP_RECOVERY_PREFIX ?? '';
if (!/^terrapod-recovery-[a-f0-9]{12}$/.test(prefix)) throw new Error('Invalid fixture prefix');
export default defineConfig({ worker: {name:`${prefix}-broker`,entrypoint:'../../../src/broker.ts',compatibilityDate:'2026-12-02',compatibilityFlags:['nodejs_compat'],workersDev:false,previewUrls:false,
  observability:{enabled:true,traces:{enabled:true}},env:{ENCRYPTION_ROOT:bindings.secret()}} });

import { bindings, defineConfig, exports } from 'cf/config';
const prefix=process.env.TP_RECOVERY_PREFIX??'';
if (!/^terrapod-recovery-[a-f0-9]{12}$/.test(prefix)) throw Error('Invalid fixture prefix');
const origin=process.env.TP_RECOVERY_CONTROL_ORIGIN??'';
if (!/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(origin)) throw Error('Invalid fixture origin');
export default defineConfig({worker:{name:`${prefix}-control-worker`,entrypoint:'./gated-control.ts',compatibilityDate:'2026-12-02',compatibilityFlags:['nodejs_compat'],workersDev:true,previewUrls:false,
observability:{enabled:true,traces:{enabled:true}},exports:{StateEvents:exports.durableObject({storage:'sqlite'}),WorkspaceLists:exports.durableObject({storage:'sqlite'})},
env:{RECOVERY_TARGET_GATE:bindings.text(process.env.TP_RECOVERY_TARGET_GATE === 'true' ? 'true' : 'false'),DB:bindings.d1({name:`${prefix}-control`}),STATE:bindings.r2({name:`${prefix}-state`}),STAGING:bindings.r2({name:`${prefix}-staging`}),ARTIFACTS:bindings.r2({name:`${prefix}-artifacts`}),SECRET_DOCS:bindings.r2({name:`${prefix}-secrets`}),BROKER:bindings.worker({worker:`${prefix}-broker`}),STATE_EVENTS:bindings.durableObject({worker:`${prefix}-control-worker`,exportName:'StateEvents'}),WORKSPACE_LISTS:bindings.durableObject({worker:`${prefix}-control-worker`,exportName:'WorkspaceLists'}),
ADMIN_TOKEN:bindings.secret(),TRANSFER_TOKEN:bindings.secret(),RUNNER_TOKEN:bindings.secret(),GRANT_SIGNING_KEY:bindings.secret(),PUBLIC_URL:bindings.text(origin),TRANSFER_URL:bindings.text('http://127.0.0.1:38988'),LOCAL_STAGING:bindings.text('true')}}});

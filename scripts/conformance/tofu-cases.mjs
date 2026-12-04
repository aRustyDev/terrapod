import {runTofu} from './tofu-driver.mjs';
export const cases=[
 {id:'opentofu.discovery-init',title:'OpenTofu 1.12.4 discovery and init',evidence:'local',requires:['opentofuInit'],schema:{initExit:'number',initSucceeded:'boolean',initSignaled:'boolean'},validateSource:v=>v.initExit===0 && v.initSucceeded && !v.initSignaled,async run(f){return runTofu(f);}},
 {id:'opentofu.managed-speculative-plan',title:'OpenTofu managed speculative plan',evidence:'local',requires:['opentofuManagedPlan'],schema:{initExit:'number',initSucceeded:'boolean',initSignaled:'boolean',planExit:'number',planSucceeded:'boolean',planSignaled:'boolean',remotePlanObserved:'boolean'},validateSource:v=>v.initExit===0 && v.initSucceeded && !v.initSignaled && v.planExit===0 && v.planSucceeded && !v.planSignaled && v.remotePlanObserved,async run(f){const r=await runTofu(f,{managed:true}); return {planExit:-1,planSucceeded:false,planSignaled:false,remotePlanObserved:false,...r};}}
];

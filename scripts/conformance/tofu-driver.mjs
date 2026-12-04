import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { spawn } from 'node:child_process';

const MAX_OUTPUT = 1024 * 1024;
async function sha256(path) {
  const hash=createHash('sha256'); for await (const chunk of createReadStream(path)) hash.update(chunk); return hash.digest('hex');
}
function command(binary,args,options) {
  return new Promise((resolve,reject)=>{
    const child=spawn(binary,args,{...options,stdio:['ignore','pipe','pipe'],timeout:120000});
    let stdout='',stderr='', size=0, overflow=false;
    for (const [stream,key] of [[child.stdout,'out'],[child.stderr,'err']]) stream.on('data',chunk=>{
      size+=chunk.length; if(size>MAX_OUTPUT) {overflow=true; child.kill('SIGKILL'); return;}
      if(key==='out') stdout+=chunk; else stderr+=chunk;
    });
    child.once('error',reject); child.once('close',(code,signal)=>resolve({code,signal,stdout,stderr,overflow}));
  });
}
function validAdapter(f, managed) {
  const a=f.opentofu, u=new URL(a?.origin || f.origin);
  const docker = typeof a?.dockerImage === 'string';
  const binaryValid = docker ? /^ghcr\.io\/opentofu\/opentofu@sha256:[a-f0-9]{64}$/.test(a.dockerImage) && typeof a.dockerCommand === 'string' && !!a.dockerCommand : isAbsolute(a?.binary || '') && /^[a-f0-9]{64}$/.test(a?.sha256 || '');
  if (!a || !binaryValid || u.protocol!=='https:' || u.username || u.password || u.pathname!=='/' || u.search || u.hash || typeof f.adminToken!=='string' || !f.adminToken || !/^[a-z0-9][a-z0-9.-]*(?::[0-9]{1,5})?$/i.test(a.hostname || '') || a.hostname!==u.host || !/^[a-z0-9][a-z0-9_-]{0,89}$/i.test(a.workspace || '')) throw new Error('invalid OpenTofu adapter');
  if (a.caFile !== undefined && !isAbsolute(a.caFile)) throw new Error('invalid CA path');
  if (managed && (docker || a.managedExecutor !== 'linux-private-outbound')) throw new Error('managed executor unavailable');
  return a;
}
export async function runTofu(f,{managed=false}={}) {
  const a=validAdapter(f,managed);
  if(!a.dockerImage && await sha256(a.binary)!==a.sha256) throw new Error('OpenTofu binary hash mismatch');
  const dir=await mkdtemp(join(tmpdir(),'conformance-tofu-'));
  try {
    const home=join(dir,'home'), project=join(dir,'project'); await mkdir(home,{mode:0o700}); await mkdir(project,{mode:0o700});
    const env={HOME:home,PATH:a.dockerImage ? (process.env.PATH || '/usr/bin:/bin') : '/usr/bin:/bin',TMPDIR:dir,TF_IN_AUTOMATION:'1',CHECKPOINT_DISABLE:'1',TF_CLI_CONFIG_FILE:join(home,'tofurc'),...(a.caFile?{SSL_CERT_FILE:a.caFile}:{})};
    await writeFile(env.TF_CLI_CONFIG_FILE,`credentials ${JSON.stringify(a.hostname)} {\n  token = ${JSON.stringify(f.adminToken)}\n}\n`,{mode:0o600});
    await writeFile(join(project,'main.tf'),`terraform {\n  cloud {\n    hostname = ${JSON.stringify(a.hostname)}\n    organization = "default"\n    workspaces { name = ${JSON.stringify(a.workspace)} }\n  }\n}\noutput "conformance" { value = "ok" }\n`,{mode:0o600});
    const opts={cwd:project,env};
    const run = args => a.dockerImage ? command(a.dockerCommand,['run','--rm','--pull','never','-v',`${project}:${project}`,'-w',project,'-v',`${home}:${home}`,...(a.caFile?['-v',`${a.caFile}:${a.caFile}:ro`]:[]),'-e','HOME','-e','TF_CLI_CONFIG_FILE','-e','TF_IN_AUTOMATION','-e','CHECKPOINT_DISABLE',...(a.caFile?['-e','SSL_CERT_FILE']:[]),a.dockerImage,...args],opts) : command(a.binary,args,opts);
    const version=await run(['version','-json']); let parsed; try {parsed=JSON.parse(version.stdout);} catch {}
    if(version.code!==0 || parsed?.terraform_version!=='1.12.4') throw new Error('OpenTofu version mismatch');
    const init=await run(['init','-input=false','-no-color']);
    const result={initExit:init.code??-1,initSucceeded:init.code===0&&!init.overflow,initSignaled:!!init.signal};
    if (!managed || !result.initSucceeded) return result;
    const plan=await run(['plan','-input=false','-no-color']);
    return {...result,planExit:plan.code??-1,planSucceeded:plan.code===0&&!plan.overflow,planSignaled:!!plan.signal,remotePlanObserved:/running plan in (?:the remote backend|terraform cloud)|remote plan|remote operations/i.test(plan.stdout+'\n'+plan.stderr)};
  } finally { await rm(dir,{recursive:true,force:true}); }
}

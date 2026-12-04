// Fixture-only client proof. Run after importing and verifying a synthetic bundle.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
const [directory, origin, secretsPath, gatewayPath, tofuPath = 'tofu'] = process.argv.slice(2);
if (!directory || !/^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/.test(origin ?? '') || !secretsPath || !gatewayPath) throw Error('Supply private directory, fixture Worker origin, secrets file, and gateway binary');
const {ADMIN_TOKEN,TRANSFER_TOKEN}=JSON.parse(await readFile(secretsPath));
if (!ADMIN_TOKEN || !TRANSFER_TOKEN) throw Error('Missing fixture tokens');
await mkdir(directory,{recursive:true,mode:0o700});
await writeFile(directory+'/cli.tfrc',`host "terrapod.example" {\n services = { "tfe.v2" = "${origin}/api/tfe/v2/" }\n}\ncredentials "terrapod.example" { token = "${ADMIN_TOKEN}" }\n`,{mode:0o600});
await writeFile(directory+'/main.tf',`terraform {\n cloud {\n hostname = "terrapod.example"\n organization = "default"\n workspaces { name = "fixture" }\n }\n}\nresource "terraform_data" "example" { input = "hosted-recovery-proof" }\n`);
const gateway=spawn(gatewayPath,[],{env:{...process.env,TP_CONTROL_URL:origin,TP_TRANSFER_TOKEN:TRANSFER_TOKEN,TP_LISTEN:'127.0.0.1:38988',TP_ALLOW_LOCAL_HTTP:'true'},stdio:['ignore','ignore','pipe']});gateway.stderr.pipe(process.stderr);
const opts={cwd:directory,env:{...process.env,TF_CLI_CONFIG_FILE:directory+'/cli.tfrc',TF_IN_AUTOMATION:'1',CHECKPOINT_DISABLE:'1'},timeout:90000};
try {
  let ready=false;for(let n=0;n<100;n++){if(await fetch('http://127.0.0.1:38988/healthz').then(r=>r.status===204).catch(()=>false)){ready=true;break;}await new Promise(r=>setTimeout(r,100));}if(!ready)throw Error('Gateway unavailable');
  const run=promisify(execFile);await run(tofuPath,['init','-no-color','-input=false'],opts);
  const before=JSON.parse((await run(tofuPath,['state','pull'],opts)).stdout);
  await run(tofuPath,['apply','-no-color','-auto-approve','-input=false'],opts);
  const after=JSON.parse((await run(tofuPath,['state','pull'],opts)).stdout);
  if (after.lineage !== before.lineage || after.serial <= before.serial || !JSON.stringify(after.resources).includes('hosted-recovery-proof')) throw Error('State verification failed');
  console.log(JSON.stringify({beforeSerial:before.serial,afterSerial:after.serial,lineagePreserved:true,expectedResource:true}));
} finally {gateway.kill();}

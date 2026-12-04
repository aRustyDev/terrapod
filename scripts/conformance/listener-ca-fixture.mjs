import {X509Certificate} from 'node:crypto';
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {createServer} from 'node:net';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
const run=promisify(execFile);
export async function startListenerCA(dir) {
 const root=join(dir,'listener-ca'), key=join(dir,'fixture-ca.key'), cert=join(dir,'fixture-ca.crt'), binary=join(dir,'fixture-ca');
 await run(process.env.TERRAPOD_OPENSSL_BIN ?? 'openssl',['genpkey','-algorithm','ED25519','-out',key]);
 await run(process.env.TERRAPOD_OPENSSL_BIN ?? 'openssl',['req','-x509','-new','-key',key,'-out',cert,'-subj','/CN=fixture-ca','-days','1','-addext','basicConstraints=critical,CA:TRUE','-addext','keyUsage=critical,keyCertSign,cRLSign']);
 await run('go',['build','-o',binary,'.'],{cwd:root,timeout:180000});
 const server=createServer(); await new Promise((yes,no)=>server.once('error',no).listen(0,'127.0.0.1',yes));
 const port=server.address().port; await new Promise(yes=>server.close(yes));
 const child=spawn(binary,[],{env:{PATH:process.env.PATH,LISTENER_CA_LISTEN:`127.0.0.1:${port}`,LISTENER_CA_CERT:await readFile(cert,'utf8'),LISTENER_CA_KEY:await readFile(key,'utf8')},stdio:'ignore'});
 let childError; child.on('error', e=>{childError=e;});
 const stopped = new Promise(resolve=>{child.once('exit',resolve); child.once('error',resolve);});
 const stop = async()=>{if(child.exitCode===null && child.signalCode===null && !childError) child.kill(); await stopped;};
 const origin=`http://127.0.0.1:${port}`;
 const authority = new X509Certificate(await readFile(cert));
 try {
  for (let attempt=0; attempt<50; attempt++) {
   if (childError || child.exitCode!==null || child.signalCode!==null) throw new Error('local listener CA exited');
   try {
    const response = await fetch(origin+'/issue', {method:'POST',redirect:'manual',
     body:JSON.stringify({name:'fixture-readiness',pool:'fixture-readiness'}),
     signal:AbortSignal.timeout(1000)});
    if (response.ok) {
     const issued = new X509Certificate((await response.json()).certificate);
     if (issued.verify(authority.publicKey)) return {origin,close:stop};
    } else await response.body?.cancel();
   } catch {}
   await delay(100);
  }
  throw new Error('local listener CA did not become ready');
 } catch(e) {await stop();throw e;}
}

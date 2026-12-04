import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {startBrowser} from '../browser-fixture.mjs';
export const stateDownloadCase={
 id:'browser.state-download', title:'Pinned browser downloads synthetic state', evidence:'local',
 schema:{status:'number',filename:'enum',matches:'boolean',serial:'number'},
 enums:{filename:['state-4.json','other']},
 validateSource:v=>v.status===200 && v.filename==='state-4.json' && v.matches===true && v.serial===4,
 async run(f, { signal } = {}) {
 if(!process.env.TERRAPOD_BROWSER_BUILD || !process.env.TERRAPOD_BROWSER_EXECUTABLE) throw Error('Browser build and executable required');
let app,context;
const lineage=randomUUID(), marker=randomBytes(24).toString('hex');
const payload=Buffer.from(JSON.stringify({version:4,terraform_version:'1.12.4',serial:4,lineage,outputs:{synthetic:{value:marker,type:'string'}},resources:[]}));
const timeout=ms=>signal ? AbortSignal.any([signal,AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
const fixtureOrigin=new URL(f.origin);
if(fixtureOrigin.protocol!=='http:' || fixtureOrigin.hostname!=='127.0.0.1' || fixtureOrigin.username || fixtureOrigin.password || fixtureOrigin.pathname!=='/' || fixtureOrigin.search || fixtureOrigin.hash) throw Error('Invalid fixture origin');
let transferOrigin;
if(f.transferOrigin){const u=new URL(f.transferOrigin);if(u.protocol!=='http:' || u.hostname!=='127.0.0.1' || u.username || u.password || u.pathname!=='/' || u.search || u.hash) throw Error('Invalid transfer origin');transferOrigin=u.origin;}
async function req(path,method='GET',data){const r=await fetch(new URL(path,fixtureOrigin),{method,headers:{authorization:'Bearer '+f.adminToken,...(data?{'content-type':'application/vnd.api+json'}:{})},...(data?{body:JSON.stringify(data)}:{}),redirect:'manual',signal:timeout(15000)});if(!r.ok)throw Error(`Fixture request failed (${r.status})`);return r;}

try{
 const name='browser-state-'+randomUUID();const ws=(await (await req('/api/tfe/v2/organizations/default/workspaces','POST',{data:{type:'workspaces',attributes:{name,'execution-mode':'local'}}})).json()).data.id;
 await req('/api/tfe/v2/workspaces/'+ws+'/actions/lock','POST');
 const md5=createHash('md5').update(payload).digest('hex');
 const sv=(await (await req('/api/tfe/v2/workspaces/'+ws+'/state-versions','POST',{data:{type:'state-versions',attributes:{serial:4,lineage,md5}}})).json()).data;
 const uploadURL=new URL(sv.attributes['hosted-state-upload-url'],fixtureOrigin);
 if(uploadURL.username || uploadURL.password || uploadURL.hash || ![fixtureOrigin.origin,transferOrigin].includes(uploadURL.origin)) throw Error('Invalid fixture upload origin');
 let u=await fetch(uploadURL,{method:'PUT',body:payload,redirect:'manual',signal:timeout(15000)});if(!u.ok)throw Error('Fixture upload failed ('+u.status+')');
 await req('/api/tfe/v2/workspaces/'+ws+'/actions/unlock','POST');
 app=await startBrowser(f,{directory:process.env.TERRAPOD_BROWSER_BUILD,executablePath:process.env.TERRAPOD_BROWSER_EXECUTABLE,signal});
 signal?.throwIfAborted();
 let token=f.adminToken;
 if(f.browserLogin){const verifier=randomBytes(32).toString('base64url'),state=randomUUID();let r=await fetch(f.origin+'/api/terrapod/v1/auth/local/authorize',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...f.browserLogin,state,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'}),redirect:'manual',signal:timeout(15000)});if(!r.ok)throw Error('auth status '+r.status);const code=(await r.json()).code;r=await fetch(f.origin+'/api/terrapod/v1/auth/token',{method:'POST',body:new URLSearchParams({grant_type:'authorization_code',code,code_verifier:verifier}),redirect:'manual',signal:timeout(15000)});if(!r.ok)throw Error('exchange status '+r.status);token=(await r.json()).session_token;}
 context=await app.browser.newContext({locale:'en-US',acceptDownloads:true,viewport:{width:1280,height:900}});
 await context.addInitScript(({origin,token})=>{if(location.origin===origin)localStorage.setItem('terrapod_auth',JSON.stringify({token,email:'fixture@example.test',userId:'fixture',roles:['admin']}));},{origin:app.origin,token});
 const page=await context.newPage();await page.goto(app.origin+'/workspaces/'+ws+'?tab=state',{timeout:90000});
 const button=page.getByRole('button',{name:'Download',exact:true}).first();await button.waitFor({state:'visible',timeout:45000});
 const [r,d]=await Promise.all([
  page.waitForResponse(r=>new URL(r.url()).origin===app.origin && new URL(r.url()).pathname==='/api/v1/state-versions/'+sv.id+'/download',{timeout:30000}),
  page.waitForEvent('download',{timeout:30000}),
  button.click(),
 ]);
 const bytes=await readFile(await d.path());
 return {status:r.status(),filename:d.suggestedFilename()==='state-4.json'?'state-4.json':'other',matches:bytes.equals(payload),serial:4};
}finally{try{await context?.close();}finally{await app?.close();}}
 }
};

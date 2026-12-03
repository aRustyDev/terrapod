import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { HttpError, json, requireBearer, now, body } from './http';
import { readConfigureArchive } from "./configure-archive";
import { configureOperatorSpec, latestInventoryBaseline, staticConfigureSpec, validInventorySnapshot } from "./configure-inventory-snapshot";

export interface ConfigureEnv { DB: D1Database; ARTIFACTS: R2Bucket; BROKER?: Fetcher; CONFIGURE_POOL_TOKEN?: string; CONFIGURE_POOL_ID?: string }
export interface ConfigureManifest { pool: string; archiveKey: string; spec: Record<string, unknown>; deadlineSeconds: number }
const digest = (v: string | ArrayBuffer) => createHash('sha256').update(typeof v === 'string' ? v : new Uint8Array(v)).digest('hex');
const id = (prefix: string) => prefix + randomUUID();
const active = `a.id=? AND a.lease_hash=? AND a.fence=? AND a.status='running' AND a.lease_expires>unixepoch() AND a.deadline_at>unixepoch() AND r.status='running' AND w.lock_owner='configure:'||r.id AND w.fence=a.fence`;
async function readBytes(request: Request, max: number): Promise<ArrayBuffer> {
 if (Number(request.headers.get('content-length')) > max) throw new HttpError(413,'Body too large');
 if (!request.body) return new ArrayBuffer(0);
 const reader=request.body.getReader(); const parts: Uint8Array[]=[]; let size=0;
 try { for (;;) { const chunk=await reader.read(); if(chunk.done) break; size+=chunk.value.byteLength; if(size>max) throw new HttpError(413,'Body too large'); parts.push(chunk.value); } }
 finally { await reader.cancel().catch(()=>undefined); reader.releaseLock(); }
 const output=new Uint8Array(size); let offset=0; for(const part of parts) { output.set(part,offset); offset+=part.byteLength; } return output.buffer;
}
async function readJson(request: Request, max: number): Promise<unknown> {
 try { return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await readBytes(request,max))); }
 catch(e) { if(e instanceof HttpError) throw e; throw new HttpError(400,'Invalid JSON'); }
}
export function validateConfigureSpec(spec: Record<string, unknown>) {
 if (!spec || typeof spec !== 'object' || !/^[a-f0-9]{64}$/.test(String(spec.archiveSha256)) || !/^sha256:[a-f0-9]{64}$/.test(String(spec.imageDigest))) throw new HttpError(422,'Invalid immutable configure spec');
 for (const key of ['configDirectory','playbook','limit','hardLimit']) if (typeof spec[key] !== 'string') throw new HttpError(422,'Invalid '+key);
 if (!Array.isArray(spec.inventoryPaths) || spec.inventoryPaths.some(x=>typeof x!=='string')) throw new HttpError(422,'Invalid inventoryPaths');
 for (const key of ['dynamicInventory','inventoryScripts']) if (typeof spec[key] !== 'boolean') throw new HttpError(422,'Invalid '+key);
 if (spec.configureAllHosts !== undefined && typeof spec.configureAllHosts !== 'boolean') throw new HttpError(422,'Invalid configureAllHosts');
 if (!spec.declaredInventory || typeof spec.declaredInventory !== 'object') throw new HttpError(422,'Invalid declaredInventory');
}
export async function createConfigure(env: ConfigureEnv, workspaceId: string, actor: string, manifest: ConfigureManifest): Promise<string> {
 const spec=configureOperatorSpec(manifest.spec);
 validateConfigureSpec(spec);
 if (!manifest.pool || !manifest.archiveKey || !Number.isSafeInteger(manifest.deadlineSeconds) || manifest.deadlineSeconds < 1 || manifest.deadlineSeconds > 86400) throw new HttpError(422,'Invalid configure manifest');
 const head = await env.ARTIFACTS.head(manifest.archiveKey);
 if (!head || head.size > 64*1024*1024) throw new HttpError(422,'Archive missing or too large');
 const archive = await env.ARTIFACTS.get(manifest.archiveKey);
 if (!archive || archive.size !== head.size || digest(await archive.arrayBuffer()) !== spec.archiveSha256) throw new HttpError(422,'Archive digest mismatch');
 const run = id('cfg-');
 try { await env.DB.prepare("INSERT INTO configure_runs(id,workspace_id,actor,pool,archive_key,spec,deadline_seconds,status,created_at) VALUES(?,?,?,?,?,?,?,'queued',unixepoch())").bind(run,workspaceId,actor,manifest.pool,manifest.archiveKey,JSON.stringify(spec),manifest.deadlineSeconds).run(); }
 catch { throw new HttpError(409,'Workspace unavailable'); }
 return run;
}
export async function getConfigure(env: ConfigureEnv, workspaceId: string, runId: string) {
 return env.DB.prepare("SELECT r.id,r.workspace_id,r.actor,r.pool,r.status,r.source_run,r.created_at, (SELECT a.result FROM configure_attempts a WHERE a.run_id=r.id AND a.status='completed' ORDER BY a.created_at DESC LIMIT 1) AS result FROM configure_runs r WHERE r.id=? AND r.workspace_id=?").bind(runId,workspaceId).first();
}
/** Create a new configure-only run for targets not known to have succeeded. The caller authorizes the workspace. */
export async function retryConfigure(env: ConfigureEnv, workspaceId: string, sourceRunId: string, actor: string, idempotencyKey: string): Promise<string> {
 if (!actor || typeof idempotencyKey!=='string' || idempotencyKey.length<1 || idempotencyKey.length>200) throw new HttpError(422,'Invalid retry idempotency key');
 const existing=await env.DB.prepare('SELECT id FROM configure_runs WHERE workspace_id=? AND source_run=? AND actor=? AND idempotency_key=?').bind(workspaceId,sourceRunId,actor,idempotencyKey).first<{id:string}>();
 if(existing) return existing.id;
 const source=await env.DB.prepare("SELECT r.*,a.targets,a.result FROM configure_runs r JOIN configure_attempts a ON a.run_id=r.id WHERE r.id=? AND r.workspace_id=? AND r.status IN ('failed','cancelled') AND a.status IN ('completed','stopped') AND a.targets IS NOT NULL ORDER BY a.created_at DESC LIMIT 1").bind(sourceRunId,workspaceId).first<any>();
 if (!source) throw new HttpError(409,'Source has no terminal target snapshot');
 const targets=JSON.parse(source.targets) as {name:string;identity:string}[];
 const result=source.result ? JSON.parse(source.result) : null;
 const byName=new Map<string,any>((result?.hosts ?? []).map((h:any)=>[h.name,h]));
 const outstanding=targets.filter(t=>{ const h=byName.get(t.name); return !h || h.failures>0 || h.unreachable>0 || h.sawUnreachable; });
 if (!outstanding.length) throw new HttpError(409,'No outstanding targets');
 const spec=configureOperatorSpec(JSON.parse(source.spec)); spec.retryTargets=outstanding;
 const run=id('cfg-');
 try {
  const inserted=await env.DB.prepare("INSERT INTO configure_runs(id,workspace_id,actor,pool,archive_key,spec,deadline_seconds,status,source_run,idempotency_key,created_at) SELECT ?,workspace_id,?,pool,archive_key,?,deadline_seconds,'queued',id,?,unixepoch() FROM configure_runs WHERE id=? AND workspace_id=? AND status IN ('failed','cancelled') RETURNING id").bind(run,actor,JSON.stringify(spec),idempotencyKey,sourceRunId,workspaceId).first();
  if(!inserted) throw new HttpError(409,'Source changed');
  return run;
 } catch(e) {
  const winner=await env.DB.prepare('SELECT id FROM configure_runs WHERE workspace_id=? AND source_run=? AND actor=? AND idempotency_key=?').bind(workspaceId,sourceRunId,actor,idempotencyKey).first<{id:string}>();
  if(winner) return winner.id;
  if(e instanceof HttpError) throw e;
  throw new HttpError(409,'Workspace unavailable or retry changed');
 }
}
export async function readConfigureArtifact(env: ConfigureEnv, workspaceId: string, runId: string, kind: string): Promise<Response> {
 if (!['log','events','payloads'].includes(kind)) throw new HttpError(404,'Artifact not found');
 const receipt=await env.DB.prepare("SELECT x.object_key FROM configure_artifacts x JOIN configure_attempts a ON a.id=x.attempt_id JOIN configure_runs r ON r.id=a.run_id WHERE r.id=? AND r.workspace_id=? AND x.kind=? AND a.status='completed' ORDER BY a.created_at DESC LIMIT 1").bind(runId,workspaceId,kind).first<{object_key:string}>();
 const obj=receipt && await env.ARTIFACTS.get(receipt.object_key); if(!obj) throw new HttpError(404,'Artifact not found'); return new Response(obj.body,{headers:{'cache-control':'no-store'}});
}
export async function cancelConfigure(env: ConfigureEnv, workspaceId: string, runId: string) {
 await env.DB.batch([
  env.DB.prepare("UPDATE configure_attempts SET status='stopping' WHERE run_id=? AND status='running' AND EXISTS(SELECT 1 FROM configure_runs WHERE id=? AND workspace_id=?)").bind(runId,runId,workspaceId),
  env.DB.prepare("UPDATE configure_runs SET status=CASE WHEN status='queued' THEN 'cancelled' ELSE 'stopping' END WHERE id=? AND workspace_id=? AND status IN ('queued','running')").bind(runId,workspaceId)
 ]);
}
/** A claim without an archive read cannot have started the workload. */
export async function expireUnstartedConfigures(env: ConfigureEnv): Promise<void> {
 await env.DB.batch([
  env.DB.prepare("UPDATE configure_attempts SET status='stopped' WHERE started_at IS NULL AND (status='stopping' OR (status='running' AND lease_expires<=unixepoch()))"),
  env.DB.prepare("UPDATE configure_runs SET status=CASE WHEN status='stopping' THEN 'cancelled' ELSE 'failed' END WHERE status IN ('running','stopping') AND EXISTS (SELECT 1 FROM configure_attempts a WHERE a.run_id=configure_runs.id AND a.started_at IS NULL AND a.status='stopped')"),
 ]);
}

export async function configureRunner(request: Request, env: ConfigureEnv, path: string[]): Promise<Response | null> {
 if (path[0] !== 'api' || path[1] !== 'v1' || path[2] !== 'configure-runner') return null;
 if (path[3] === 'claim' && path.length === 4 && request.method === 'POST') {
  requireBearer(request,env.CONFIGURE_POOL_TOKEN);
  if (!env.CONFIGURE_POOL_ID) throw new HttpError(503,'Configure pool is not configured');
  await expireUnstartedConfigures(env);
  const token='tpcfg_'+randomBytes(32).toString('hex'), attempt=id('attempt-'), t=now();
  const row=await env.DB.prepare("INSERT INTO configure_attempts(id,run_id,fence,lease_hash,lease_expires,deadline_at,status,created_at) SELECT ?,r.id,w.fence,?, ?,?+r.deadline_seconds,'running',? FROM configure_runs r JOIN workspaces w ON w.id=r.workspace_id WHERE r.status='queued' AND r.pool=? AND w.lock_owner='configure:'||r.id ORDER BY r.created_at,r.id LIMIT 1 RETURNING *").bind(attempt,digest(token),t+60,t,t,env.CONFIGURE_POOL_ID).first<any>();
  if (!row) return new Response(null,{status:204});
  const run=await env.DB.prepare('SELECT * FROM configure_runs WHERE id=?').bind(row.run_id).first<any>();
  const spec = JSON.parse(run.spec);
  // Previously queued specs could include unknown operator-supplied fields.
  if (spec.derivedBaseline !== undefined) {
   const parent = run.parent_run_id && spec.configureAllHosts !== true && staticConfigureSpec(spec) && await env.DB.prepare(
    "SELECT 1 FROM managed_runs WHERE id=? AND json_array_length(targets_json)=0 AND json_array_length(replacements_json)=0",
   ).bind(run.parent_run_id).first();
   const verified = parent ? await latestInventoryBaseline(env.DB, run.workspace_id, spec) : undefined;
   if (!verified || JSON.stringify(spec.derivedBaseline) !== JSON.stringify(verified)) delete spec.derivedBaseline;
  }
  return json({version:1,runId:run.id,attemptId:attempt,fence:row.fence,pool:run.pool,leaseToken:token,leaseExpiresAt:row.lease_expires,deadlineAt:row.deadline_at,spec});
 }
 if (path[3] !== 'attempts' || !path[4]) throw new HttpError(404,'Not found');
 const attempt=path[4], action=path[5];
 if (action === 'stopped' && path.length===6 && request.method==='POST') {
  requireBearer(request,env.CONFIGURE_POOL_TOKEN);
  const pool = env.CONFIGURE_POOL_ID;
  if (!pool) throw new HttpError(503, "Configure pool is not configured");
  const [, , ack] = await env.DB.batch([
   env.DB.prepare("UPDATE configure_attempts SET status='stopped' WHERE id=? AND status IN ('running','stopping') AND EXISTS (SELECT 1 FROM configure_runs r WHERE r.id=run_id AND r.pool=? AND (r.status='stopping' OR lease_expires<=unixepoch() OR deadline_at<=unixepoch()))").bind(attempt,pool),
   env.DB.prepare("UPDATE configure_runs SET status=CASE WHEN status='stopping' THEN 'cancelled' ELSE 'failed' END WHERE id=(SELECT a.run_id FROM configure_attempts a JOIN configure_runs r ON r.id=a.run_id WHERE a.id=? AND a.status='stopped' AND r.pool=?) AND status IN ('running','stopping')").bind(attempt,pool),
   env.DB.prepare("SELECT a.id FROM configure_attempts a JOIN configure_runs r ON r.id=a.run_id WHERE a.id=? AND r.pool=? AND a.status IN ('stopped','completed')").bind(attempt,pool),
  ]);
  if (!ack.results.length) throw new HttpError(409, "Stop is not yet recorded for this attempt");
  return new Response(null,{status:204});
 }
 const bearer=request.headers.get('authorization') ?? '', token=bearer.startsWith('Bearer ') ? bearer.slice(7) : '';
 if (!/^tpcfg_[a-f0-9]{64}$/.test(token)) throw new HttpError(401,'Invalid configure lease');
 const fence=Number(request.headers.get('x-terrapod-fence')); if (!Number.isSafeInteger(fence) || fence<1) throw new HttpError(409,'Invalid fence');
 const args=[attempt,digest(token),fence] as const;
 const row=await env.DB.prepare(`SELECT a.*,r.archive_key,r.spec FROM configure_attempts a JOIN configure_runs r ON r.id=a.run_id JOIN workspaces w ON w.id=r.workspace_id WHERE ${active}`).bind(...args).first<any>();
 if (!row && action === "complete" && path.length === 6 && request.method === "PUT") {
  const result = JSON.stringify(await body(request, 1024 * 1024));
  const receipt = await env.DB.prepare("SELECT id FROM configure_attempts WHERE id=? AND lease_hash=? AND fence=? AND status='completed' AND lease_expires>unixepoch() AND result=?")
   .bind(...args, result).first();
  if (receipt) return new Response(null, { status: 204 });
 }
 if (!row) throw new HttpError(409,'Lease expired or fenced');
 if (action==='heartbeat' && request.method==='POST' && path.length===6) {
  const updated=await env.DB.prepare(`UPDATE configure_attempts SET lease_expires=MIN(unixepoch()+60,deadline_at) WHERE id IN (SELECT a.id FROM configure_attempts a JOIN configure_runs r ON r.id=a.run_id JOIN workspaces w ON w.id=r.workspace_id WHERE ${active}) RETURNING id`).bind(...args).first();
  if (!updated) throw new HttpError(409,'Lease expired or fenced'); return new Response(null,{status:204});
 }
 if (action==='archive' && request.method==='GET' && path.length===6) {
  const activated = await env.DB.prepare(`UPDATE configure_attempts SET started_at=COALESCE(started_at,unixepoch()) WHERE id IN (SELECT a.id FROM configure_attempts a JOIN configure_runs r ON r.id=a.run_id JOIN workspaces w ON w.id=r.workspace_id WHERE ${active}) RETURNING id`).bind(...args).first();
  if (!activated) throw new HttpError(409, "Lease expired or fenced");
  const archive = await env.DB.prepare(`SELECT r.* FROM configure_attempts a JOIN configure_runs r ON r.id=a.run_id JOIN workspaces w ON w.id=r.workspace_id WHERE ${active}`)
   .bind(...args).first<Parameters<typeof readConfigureArchive>[1]>();
  if (!archive) throw new HttpError(409, "Lease expired or fenced");
  return readConfigureArchive(env, archive);
 }
 if (action==='targets' && request.method==='PUT' && path.length===6) {
  const targets=await readJson(request,1024*1024) as any; if (!Array.isArray(targets) || targets.some((x:any)=>!x || typeof x.name!=='string' || !/^[a-f0-9]{64}$/.test(x.identity)) || new Set(targets.map((x:any)=>x.name)).size!==targets.length) throw new HttpError(422,'Invalid targets');
  const retry = JSON.parse(row.spec).retryTargets as { name: string; identity: string }[] | undefined;
  if (retry && targets.length > 0) {
   const identities = new Map(retry.map(target => [target.name, target.identity]));
   if (targets.length !== identities.size || targets.some(target => identities.get(target.name) !== target.identity)) {
    throw new HttpError(409, "Targets differ from the pinned retry");
   }
  }
  const value=JSON.stringify(targets);
  const saved=await env.DB.prepare(`UPDATE configure_attempts SET targets=? WHERE id IN (SELECT a.id FROM configure_attempts a JOIN configure_runs r ON r.id=a.run_id JOIN workspaces w ON w.id=r.workspace_id WHERE ${active}) AND (targets IS NULL OR targets=?) RETURNING id`).bind(value,...args,value).first(); if (!saved) throw new HttpError(409,'Targets already set or fenced'); return new Response(null,{status:204});
 }
 if (action==='artifacts' && request.method==='PUT' && path.length===7 && ['log','events','payloads'].includes(path[6])) {
  const bytes=await readBytes(request,32*1024*1024);
  const sha=digest(bytes), key=`configure/${row.run_id}/${attempt}/${path[6]}/${sha}`;
  await env.ARTIFACTS.put(key,bytes,{onlyIf:{etagDoesNotMatch:'*'}});
  const saved=await env.DB.prepare(`INSERT INTO configure_artifacts(attempt_id,kind,object_key,sha256,size) SELECT a.id,?,?,?,? FROM configure_attempts a JOIN configure_runs r ON r.id=a.run_id JOIN workspaces w ON w.id=r.workspace_id WHERE ${active} ON CONFLICT(attempt_id,kind) DO UPDATE SET sha256=excluded.sha256 WHERE configure_artifacts.sha256=excluded.sha256 RETURNING attempt_id`).bind(path[6],key,sha,bytes.byteLength,...args).first(); if(!saved) throw new HttpError(409,'Artifact conflict or fenced'); return new Response(null,{status:204});
 }
 if(action==='complete' && request.method==='PUT' && path.length===6) {
  const result=await body(request,1024*1024) as any;
  const fields=['ok','changed','failures','unreachable','ignored','rescued','skipped'];
  if (!result || !['success','failure'].includes(result.outcome) || !Number.isInteger(result.exitCode) || !Array.isArray(result.hosts) || result.hosts.some((h:any)=>!h || typeof h.name!=='string' || typeof h.sawUnreachable!=='boolean' || fields.some(k=>!Number.isSafeInteger(h[k]) || h[k]<0)) || new Set(result.hosts.map((h:any)=>h.name)).size!==result.hosts.length || (result.outcome==='success' && result.exitCode!==0)) throw new HttpError(422,'Invalid result');
  const targets=JSON.parse(row.targets ?? 'null');
  const targetNames = new Set(Array.isArray(targets) ? targets.map(target => target.name) : []);
  if (!Array.isArray(targets) || (result.outcome === "success" && !targetNames.size) ||
      result.hosts.some((host: { name: string }) => !targetNames.has(host.name))) {
   throw new HttpError(422,'Result hosts do not match targets');
  }
  const snapshot: unknown = result.inventorySnapshot;
  if (snapshot !== undefined) {
   const cleanHosts = new Set(result.hosts.filter((host: {
    failures: number; unreachable: number; ignored: number; sawUnreachable: boolean;
   }) => !host.failures && !host.unreachable && !host.ignored && !host.sawUnreachable).map((host: { name: string }) => host.name));
   if (result.outcome !== "success" || !staticConfigureSpec(JSON.parse(row.spec)) || !validInventorySnapshot(snapshot) ||
       [...targetNames].some(name => typeof name !== "string" || !cleanHosts.has(name) || !Object.hasOwn(snapshot.hosts, name))) {
    throw new HttpError(422, "Invalid inventory snapshot");
   }
  }
  const done=await env.DB.prepare(`UPDATE configure_attempts SET status='completed',result=? WHERE id IN (SELECT a.id FROM configure_attempts a JOIN configure_runs r ON r.id=a.run_id JOIN workspaces w ON w.id=r.workspace_id WHERE ${active} AND a.targets IS NOT NULL AND (SELECT count(*) FROM configure_artifacts WHERE attempt_id=a.id)=3) RETURNING run_id`).bind(JSON.stringify(result),...args).first();
  if(!done) throw new HttpError(409,'Missing receipts or fenced'); return new Response(null,{status:204});
 }
 throw new HttpError(404,'Not found');
}

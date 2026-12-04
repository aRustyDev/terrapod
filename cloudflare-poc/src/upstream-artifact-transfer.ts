import { AwsClient } from "aws4fetch";
import { encryptedSize } from "./envelope";
import { body, HttpError, integer, now, requireBearer, string } from "./http";
import { upstreamArtifactLease } from "./upstream-runner";
import type { ControlEnv } from "./control";

const limit = 256 * 1024 * 1024;
type Transfer = {id:string;run_id:string;phase:string;kind:string;nonce:string;token_hash:string;
  staging_key:string;object_key:string;wrapped_key:string;expires_at:number;committed_at:number|null};

async function uploadURL(request: Request, env: ControlEnv, row: Transfer): Promise<string> {
  if (env.LOCAL_STAGING === "true") return new URL(`/internal/upstream-artifacts/${row.run_id}/${row.kind}/stage/${row.id}`,env.PUBLIC_URL ?? request.url).href;
  if (!env.R2_ACCOUNT_ID || !env.R2_STAGING_BUCKET || !env.R2_STAGING_ACCESS_KEY_ID || !env.R2_STAGING_SECRET_ACCESS_KEY) throw new HttpError(503,"Staging signer unavailable");
  const signer = new AwsClient({accessKeyId:env.R2_STAGING_ACCESS_KEY_ID,secretAccessKey:env.R2_STAGING_SECRET_ACCESS_KEY,sessionToken:env.R2_STAGING_SESSION_TOKEN,service:"s3",region:"auto"});
  const url = new URL(`https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${env.R2_STAGING_BUCKET}/${row.staging_key}`);
  url.searchParams.set("X-Amz-Expires",String(row.expires_at-now()));
  return (await signer.sign(url.href,{method:"PUT",headers:{"content-type":"application/octet-stream","if-none-match":"*"},aws:{signQuery:true,allHeaders:true}})).url;
}

// Private gateway protocol. Only the gateway bearer can call it; start also
// authenticates the original attempt capability and commits revalidate it.
export async function upstreamArtifactTransferRoute(request: Request, env: ControlEnv, pathname: string): Promise<Response> {
  requireBearer(request,env.TRANSFER_TOKEN);
  const match=/^\/internal\/upstream-artifacts\/(run-[a-f0-9-]{36})\/(plan-log|apply-log|plan-json-output)\/(start|stage|commit)(?:\/(upl-[a-f0-9-]{36}))?$/.exec(pathname);
  if (!match) throw new HttpError(404,"Transfer not found");
  const [,runID,kind,action,transferID]=match;
  if (action === "start" && request.method === "POST" && !transferID) {
    const input=await body(request);
    const authorization=string(input.authorization,/^Bearer runlease\.[a-f0-9-]{72}$/, "runner authorization");
    const attempt=await upstreamArtifactLease(new Request("https://control/internal",{headers:{authorization}}),env,runID,kind);
    const id="upl-"+crypto.randomUUID(), phase=kind === "apply-log" ? "apply" : "plan";
    const expires=Math.min(now()+900,attempt.lease_expires ?? 0);
    if (expires<=now() || !attempt.lease_hash || !attempt.lease_nonce) throw new HttpError(401,"Attempt expired");
    const wrap=await env.BROKER.fetch("https://broker/wrap",{method:"POST",body:JSON.stringify({context:id})});
    if (!wrap.ok) throw new HttpError(503,"Key broker unavailable");
    const material=await wrap.json<{key:string;wrapped:string}>();
    if (!material.key || !material.wrapped) throw new HttpError(503,"Key broker unavailable");
    const staging=`upstream-artifact-staging/${runID}/${id}.tps`, key=`upstream-artifacts/${runID}/${id}.tps`;
    const row: Transfer={id,run_id:runID,phase,kind,nonce:attempt.lease_nonce,token_hash:attempt.lease_hash,
      staging_key:staging,object_key:key,wrapped_key:material.wrapped,expires_at:expires,committed_at:null};
    await env.DB.batch([
      env.DB.prepare("INSERT INTO upstream_artifact_transfers (id,run_id,phase,kind,nonce,token_hash,staging_key,object_key,wrapped_key,expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .bind(id,runID,phase,kind,row.nonce,row.token_hash,staging,key,row.wrapped_key,expires),
      env.DB.prepare("INSERT INTO upstream_artifact_uploads (object_key,run_id,phase,nonce,expires_at,status) VALUES (?,?,?,?,?,'writing')")
        .bind(key,runID,phase,row.nonce,expires),
    ]);
    return Response.json({transferId:id,key:material.key,uploadURL:await uploadURL(request,env,row),local:env.LOCAL_STAGING === "true",maxBytes:limit});
  }
  if (!transferID) throw new HttpError(404,"Transfer not found");
  const row=await env.DB.prepare("SELECT * FROM upstream_artifact_transfers WHERE id=? AND run_id=? AND kind=?")
    .bind(transferID,runID,kind).first<Transfer>();
  if (!row) throw new HttpError(404,"Transfer not found");
  if (action === "stage" && request.method === "PUT" && env.LOCAL_STAGING === "true") {
    if (row.expires_at<=now() || !request.body) throw new HttpError(403,"Transfer expired");
    const object=await env.STAGING.put(row.staging_key,request.body,{onlyIf:{etagDoesNotMatch:"*"}});
    if (!object) throw new HttpError(409,"Staging object exists");
    if (object.size>encryptedSize(limit)) {await env.STAGING.delete(row.staging_key);throw new HttpError(413,"Artifact exceeds limit");}
    return new Response(null,{status:200,headers:{etag:object.httpEtag}});
  }
  if (action !== "commit" || request.method !== "POST") throw new HttpError(404,"Transfer not found");
  const input=await body(request), size=integer(input.size,1,limit,"artifact size");
  const digest=string(input.sha256,/^[a-f0-9]{64}$/, "artifact digest"), etag=string(input.etag,/^"[^"\r\n]{1,128}"$/, "staging ETag");
  const slot=kind === "plan-json-output" ? "upstream_json" : "log", digestCol=slot === "log" ? "log_sha256" : "upstream_json_digest";
  if (row.committed_at) {
    const prior=await env.DB.prepare(`SELECT ${slot}_key AS key, ${digestCol} AS digest, ${slot}_plain_size AS size FROM run_attempts WHERE run_id=? AND phase=? AND nonce=?`)
      .bind(runID,row.phase,row.nonce).first<{key:string;digest:string;size:number}>();
    if (prior?.key===row.object_key && prior.digest===digest && prior.size===size) return new Response(null,{status:200});
    throw new HttpError(409,"Artifact retry content changed");
  }
  if (row.expires_at<=now()) throw new HttpError(409,"Artifact transfer expired");
  const object=await env.STAGING.get(row.staging_key);
  if (!object) throw new HttpError(409,"Staged artifact missing");
  if (object.size!==encryptedSize(size) || object.httpEtag!==etag) {await object.body.cancel();throw new HttpError(422,"Staged artifact receipt mismatch");}
  const stored=await env.ARTIFACTS.put(row.object_key,object.body,{onlyIf:{etagDoesNotMatch:"*"},customMetadata:{sha256:digest}});
  if (!stored) {
    const existing=await env.ARTIFACTS.head(row.object_key);
    if (existing?.size!==object.size || existing.customMetadata?.sha256!==digest) throw new HttpError(409,"Artifact object conflict");
  }
  const allowed=row.phase === "plan" ? ["planning","planned","apply_queued","applying","applied","failed","state_diverged"] : ["applying","applied","failed","state_diverged"];
  const update=env.DB.prepare(`UPDATE run_attempts SET ${slot}_key=CASE WHEN ${digestCol} IS NULL THEN ? ELSE ${slot}_key END,`+
    ` ${slot}_transfer_id=CASE WHEN ${digestCol} IS NULL THEN ? ELSE ${slot}_transfer_id END,`+
    ` ${slot}_plain_size=CASE WHEN ${digestCol} IS NULL THEN ? ELSE ${slot}_plain_size END, ${digestCol}=COALESCE(${digestCol},?)`+
    ` WHERE run_id=? AND phase=? AND nonce=? AND (${digestCol} IS NULL OR ${digestCol}=?)`+
    ` AND EXISTS (SELECT 1 FROM upstream_artifact_uploads u WHERE u.object_key=? AND u.status='writing' AND u.expires_at>unixepoch())`+
    ` AND EXISTS (SELECT 1 FROM managed_runs r JOIN workspaces w ON w.id=r.workspace_id WHERE r.id=run_attempts.run_id`+
    ` AND run_attempts.artifact_token_hash=? AND run_attempts.artifact_token_expires>unixepoch()`+
    ` AND r.status IN (${allowed.map(()=>"?").join(",")}) AND w.deleted_at IS NULL`+
    ` AND ((r.lease_nonce=run_attempts.nonce AND r.lease_hash=run_attempts.artifact_token_hash AND r.lease_expires>unixepoch())`+
    (env.CONFIGURE_ENABLED === "true" ? ` OR (run_attempts.phase='apply' AND r.status='applied' AND run_attempts.apply_retired_at > unixepoch()-120)` : "") +
    ` OR (run_attempts.phase='plan' AND r.status<>'planning' AND run_attempts.upstream_has_changes IS NOT NULL`+
    ` AND ((r.plan_digest IS NOT NULL AND r.plan_digest=run_attempts.upstream_plan_digest)`+
    ` OR (r.plan_only=1 AND r.status='applied' AND r.has_changes=run_attempts.upstream_has_changes))))) RETURNING ${slot}_key AS object_key`)
    .bind(row.object_key,row.id,size,digest,runID,row.phase,row.nonce,digest,row.object_key,row.token_hash,...allowed);
  const mark=env.DB.prepare(`UPDATE upstream_artifact_transfers SET committed_at=unixepoch() WHERE id=? AND EXISTS`+
    ` (SELECT 1 FROM run_attempts WHERE run_id=? AND phase=? AND nonce=? AND ${slot}_key=?)`)
    .bind(row.id,runID,row.phase,row.nonce,row.object_key);
  const clear=env.DB.prepare(`DELETE FROM upstream_artifact_uploads WHERE object_key=? AND EXISTS`+
    ` (SELECT 1 FROM run_attempts WHERE run_id=? AND phase=? AND nonce=? AND ${slot}_key=?)`)
    .bind(row.object_key,runID,row.phase,row.nonce,row.object_key);
  const result=await env.DB.batch([update,mark,clear]);
  const winner=result[0].results[0] as {object_key:string}|undefined;
  if (!winner) throw new HttpError(409,"Artifact or attempt changed");
  // A duplicate with a different envelope returns success, retaining the
  // first accepted object. The candidate is left for guarded reconciliation.
  return new Response(null,{status:200});
}

// Keep tombstones and revisit them: a gateway that was interrupted after its
// grant expired may still complete a late object PUT.
export async function reapUpstreamArtifactTransfers(env: Pick<ControlEnv,"DB"|"STAGING">): Promise<void> {
  const rows=await env.DB.prepare("SELECT id,staging_key FROM upstream_artifact_transfers WHERE expires_at<=unixepoch() ORDER BY checked_at,expires_at LIMIT 50")
    .all<{id:string;staging_key:string}>();
  for (const row of rows.results) {
    await env.STAGING.delete(row.staging_key);
    await env.DB.prepare("UPDATE upstream_artifact_transfers SET checked_at=unixepoch() WHERE id=?").bind(row.id).run();
  }
}

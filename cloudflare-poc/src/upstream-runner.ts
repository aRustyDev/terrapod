import { createHash } from "node:crypto";
import { plaintext } from "./envelope";
import { HttpError } from "./http";
import { readPlan, runByID, runnerArtifact, type Run } from "./runs";
import { restoredTransfer } from "./deleted-workspaces";
import type { ControlEnv } from "./control";

interface Transfer { id: string; wrapped_key: string }
interface StoredState { id: string; upload_id: string | null; object_key: string | null; plain_size: number | null }

// The caller must first authenticate a current runner lease with runLease.
export async function upstreamRunnerRead(request: Request, env: ControlEnv, run: Run, kind: string): Promise<Response> {
  if (request.method !== "GET") throw new HttpError(404, "Not found");
  if (!["planning", "applying"].includes(run.status)) throw new HttpError(409, "Run attempt is not active");
  if (kind === "config") return runnerArtifact(request, env, run, "config");
  if (kind === "plan-file") return readPlan(env, run);
  if (kind === "lock-file" || kind === "plan-artifacts") return upstreamLockedArtifactRead(env, run, kind);
  if (kind !== "state") throw new HttpError(404, "Not found");
  if (!run.base_version) throw new HttpError(404, "No prior state");
  const state = await env.DB.prepare("SELECT s.id, s.upload_id, s.object_key, s.plain_size" +
    " FROM state_versions s JOIN managed_runs r ON r.base_version = s.id JOIN workspaces w ON w.id = r.workspace_id" +
    " WHERE r.id = ? AND r.workspace_id = s.workspace_id AND r.lease_hash = ? AND r.lease_nonce = ?" +
    " AND r.lease_expires > unixepoch() AND r.status IN ('planning','applying')" +
    " AND w.deleted_at IS NULL AND s.committed_at IS NOT NULL AND s.deleted_at IS NULL")
    .bind(run.id, run.lease_hash, run.lease_nonce).first<StoredState>();
  if (!state?.upload_id || !state.object_key || !state.plain_size) throw new HttpError(409, "State or attempt changed");
  const transfer = await restoredTransfer<Transfer>(env, state.upload_id, state.id);
  if (!transfer) throw new HttpError(503, "State key is unavailable");
  const object = await env.STATE.get(state.object_key);
  if (!object) throw new HttpError(503, "State content is unavailable");
  const unwrapped = await env.BROKER.fetch("https://broker/unwrap", {
    method: "POST", body: JSON.stringify({ context: transfer.id, wrapped: transfer.wrapped_key }),
  });
  if (!unwrapped.ok) { await object.body.cancel(); throw new HttpError(503, "State key broker unavailable"); }
  const key = await unwrapped.json<{ key: string }>();
  return new Response(plaintext(object.body, key.key, state.plain_size), {
    headers: { "content-type": "application/octet-stream", "content-length": String(state.plain_size),
      "cache-control": "private, no-store" },
  });
}

// Upstream uploads its plan before posting plan-result. Keep a guarded,
// immutable per-attempt receipt until the result supplies has_changes.
export async function upstreamRunnerWrite(request: Request, env: ControlEnv, run: Run, kind: string): Promise<Response> {
  if (request.method !== "PUT" || !["plan-file", "lock-file", "plan-artifacts"].includes(kind)) throw new HttpError(404, "Not found");
  if (run.status !== "planning" || !run.lease_nonce || !run.lease_hash) throw new HttpError(409, "An active plan lease is required");
  const length = Number(request.headers.get("content-length"));
  if (!request.body || !Number.isSafeInteger(length) || length < 1 || length > 16 * 1024 * 1024) throw new HttpError(413, "Invalid artifact size");
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength !== length) throw new HttpError(422, "Artifact length differs from its declaration");
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), b => b.toString(16).padStart(2, "0")).join("");
  const part = kind === "plan-file" ? "plan" : kind === "lock-file" ? "lock" : "tar";
  const key = `${run.id}/upstream-${part}/${run.lease_nonce}/${digest}`;
  await env.ARTIFACTS.put(key, bytes, { onlyIf: { etagDoesNotMatch: "*" } });
  // part is chosen from the closed set above, never from user input.
  const receipt = await env.DB.prepare(`UPDATE run_attempts SET upstream_${part}_key = ?, upstream_${part}_digest = ?` +
    ` WHERE run_id = ? AND phase = 'plan' AND nonce = ? AND (upstream_${part}_digest IS NULL OR upstream_${part}_digest = ?)` +
    " AND EXISTS (SELECT 1 FROM managed_runs r JOIN workspaces w ON w.id = r.workspace_id WHERE r.id = run_attempts.run_id" +
    " AND r.status = 'planning' AND r.lease_hash = ? AND r.lease_nonce = ? AND r.lease_expires > unixepoch() AND w.deleted_at IS NULL" +
    " AND w.latest_version IS r.base_version AND w.state_diverged = 0) RETURNING run_id")
    .bind(key, digest, run.id, run.lease_nonce, digest, run.lease_hash, run.lease_nonce).first();
  if (!receipt) throw new HttpError(409, "Artifact or plan lease changed");
  if (kind === "plan-file") {
    const reported = await env.DB.prepare("SELECT upstream_has_changes FROM run_attempts WHERE run_id=? AND phase='plan' AND nonce=?")
      .bind(run.id, run.lease_nonce).first<{upstream_has_changes:number | null}>();
    if (reported?.upstream_has_changes !== null && reported?.upstream_has_changes !== undefined) {
      const synthetic = new Request("https://control/internal/plan", {method:"PUT", body:bytes,
        headers:{"content-length":String(length), "x-terrapod-plan-has-changes":String(reported.upstream_has_changes)}});
      await runnerArtifact(synthetic, env, run, "plan");
    }
  }
  return new Response(null, { status: 204 });
}

export async function upstreamPlanResult(request: Request, env: ControlEnv, run: Run): Promise<Response> {
  if (request.method !== "POST" || !run.lease_nonce || !run.lease_hash) throw new HttpError(409, "An active plan lease is required");
  const result: unknown = await request.json();
  if (!result || typeof result !== "object" || typeof (result as {has_changes?: unknown}).has_changes !== "boolean") {
    throw new HttpError(422, "has_changes must be a boolean");
  }
  const changes = (result as {has_changes:boolean}).has_changes ? 1 : 0;
  const receipt = await env.DB.prepare("UPDATE run_attempts SET upstream_has_changes = ? WHERE run_id = ? AND phase = 'plan' AND nonce = ?" +
    " AND (upstream_has_changes IS NULL OR upstream_has_changes = ?) AND EXISTS (SELECT 1 FROM managed_runs r JOIN workspaces w ON w.id=r.workspace_id" +
    " WHERE r.id = run_attempts.run_id AND r.lease_nonce = run_attempts.nonce AND r.lease_hash = ? AND r.lease_expires > unixepoch()" +
    " AND r.status IN ('planning','planned','applied') AND w.deleted_at IS NULL AND w.state_diverged = 0" +
    " AND (r.status <> 'planning' OR w.latest_version IS r.base_version)) RETURNING upstream_plan_key")
    .bind(changes, run.id, run.lease_nonce, changes, run.lease_hash).first<{upstream_plan_key:string | null}>();
  if (!receipt) throw new HttpError(409, "Plan result or lease changed");
  if (run.plan_only === 1 && run.status === "planning") {
    const settled = await env.DB.prepare("UPDATE managed_runs SET status='applied', has_changes=?, updated_at=unixepoch()" +
      " WHERE id=? AND plan_only=1 AND status='planning' AND lease_nonce=? AND lease_hash=? AND lease_expires>unixepoch()" +
      " AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id=managed_runs.workspace_id AND w.deleted_at IS NULL" +
      " AND w.latest_version IS managed_runs.base_version AND w.state_diverged=0) RETURNING id")
      .bind(changes, run.id, run.lease_nonce, run.lease_hash).first();
    if (!settled) throw new HttpError(409, "Plan lease changed");
  } else if (receipt.upstream_plan_key && run.status === "planning") {
    const object = await env.ARTIFACTS.get(receipt.upstream_plan_key);
    if (!object) throw new HttpError(503, "Plan artifact is unavailable");
    const bytes = await object.arrayBuffer();
    const synthetic = new Request("https://control/internal/plan", { method: "PUT", body: bytes,
      headers: { "content-length": String(bytes.byteLength), "x-terrapod-plan-has-changes": String(changes) } });
    await runnerArtifact(synthetic, env, run, "plan");
  }
  return Response.json({status: "ok"});
}

export async function upstreamLockedArtifactRead(env: ControlEnv, run: Run, kind: string): Promise<Response> {
  if (!["lock-file", "plan-artifacts"].includes(kind)) throw new HttpError(404, "Not found");
  const column = kind === "lock-file" ? "upstream_lock_key" : "upstream_tar_key";
  if (run.status !== "applying" || !run.plan_digest) throw new HttpError(409, "An approved apply lease is required");
  const receipt = await env.DB.prepare(`SELECT a.${column} AS artifact_key FROM run_attempts a JOIN managed_runs r ON r.id = a.run_id` +
    " JOIN workspaces w ON w.id=r.workspace_id WHERE a.run_id = ? AND a.phase = 'plan' AND a.upstream_plan_digest = r.plan_digest" +
    ` AND a.${column} IS NOT NULL AND r.status = 'applying' AND r.lease_hash = ? AND r.lease_nonce = ?` +
    " AND r.lease_expires > unixepoch() AND w.deleted_at IS NULL ORDER BY a.claimed_at DESC LIMIT 1")
    .bind(run.id, run.lease_hash, run.lease_nonce).first<{artifact_key:string}>();
  if (!receipt) throw new HttpError(404, "Lock file not found");
  const object = await env.ARTIFACTS.get(receipt.artifact_key);
  if (!object) throw new HttpError(503, "Lock file unavailable");
  return new Response(object.body, {headers:{"content-type":"application/octet-stream", "cache-control":"no-store"}});
}

export async function upstreamStateDiverged(request: Request, env: ControlEnv, run: Run): Promise<Response> {
  if (request.method !== "POST") throw new HttpError(404, "Not found");
  const updated = await env.DB.prepare("UPDATE managed_runs SET status='state_diverged', updated_at=unixepoch()" +
    " WHERE id=? AND status='applying' AND lease_hash=? AND lease_nonce=? AND lease_expires>unixepoch()" +
    " AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id=managed_runs.workspace_id AND w.deleted_at IS NULL" +
    " AND w.lock_owner='run:' || managed_runs.id) RETURNING id")
    .bind(run.id, run.lease_hash, run.lease_nonce).first();
  if (!updated) {
    const prior = await env.DB.prepare("SELECT r.id FROM managed_runs r JOIN workspaces w ON w.id=r.workspace_id" +
      " WHERE r.id=? AND r.status='state_diverged' AND r.lease_hash=? AND r.lease_nonce=?" +
      " AND r.lease_expires>unixepoch() AND w.deleted_at IS NULL AND w.state_diverged=1")
      .bind(run.id, run.lease_hash, run.lease_nonce).first();
    if (!prior) throw new HttpError(409, "Apply lease changed");
  }
  return new Response(null,{status:204});
}

// Successful upstream apply is accepted only after a run-owned state commit.
export async function upstreamApplyResult(request: Request, env: ControlEnv, run: Run): Promise<Response> {
  if (request.method !== "POST") throw new HttpError(404, "Not found");
  const proof = await env.DB.prepare("SELECT s.sha256 FROM run_unchanged_receipts p JOIN state_versions s ON s.id=p.baseline_version" +
    " JOIN workspaces w ON w.id=s.workspace_id JOIN managed_runs r ON r.id=p.run_id" +
    " WHERE p.run_id=? AND p.lease_hash=? AND p.lease_nonce=? AND r.lease_hash=p.lease_hash AND r.lease_nonce=p.lease_nonce" +
    " AND r.status='applying' AND r.lease_expires>unixepoch() AND w.latest_version=s.id AND w.fence=p.fence")
    .bind(run.id,run.lease_hash,run.lease_nonce).first<{sha256:string}>();
  const synthetic = new Request("https://control/internal/complete", {method:"POST", body:JSON.stringify(proof ? {outcome:"unchanged", "state-sha256":proof.sha256} : {outcome:"success"})});
  await runnerArtifact(synthetic, env, run, "complete");
  const current = await env.DB.prepare("SELECT status FROM managed_runs WHERE id=?").bind(run.id).first<{status:string}>();
  if (current?.status !== "applied") throw new HttpError(409, "Final run-owned state was not committed; workspace is divergent");
  return Response.json({status:"ok"});
}

// This capability grants ONLY final attempt artifacts; it is not valid for
// state, results, or any other runner route. The DB mutation checks it again.
export async function upstreamArtifactLease(request: Request, env: ControlEnv, runID: string, kind: string): Promise<Run> {
  const phase = kind === "apply-log" ? "apply" : "plan";
  if (!["plan-json-output", "plan-log", "apply-log"].includes(kind)) throw new HttpError(404, "Not found");
  const authorization = request.headers.get("authorization") ?? "";
  if (!/^Bearer runlease\.[a-f0-9-]{72}$/.test(authorization)) throw new HttpError(401, "Runner lease required");
  const digest = createHash("sha256").update(authorization.slice(7)).digest("hex");
  const attempt = await env.DB.prepare("SELECT a.nonce, a.artifact_token_expires FROM run_attempts a JOIN managed_runs r ON r.id=a.run_id" +
    " JOIN workspaces w ON w.id=r.workspace_id WHERE a.run_id=? AND a.phase=? AND a.artifact_token_hash=?" +
    " AND a.artifact_token_expires>unixepoch() AND w.deleted_at IS NULL AND r.status<>'cancelled'")
    .bind(runID, phase, digest).first<{nonce:string; artifact_token_expires:number}>();
  if (!attempt) throw new HttpError(401, "Attempt artifact capability expired");
  const run = await runByID(env, runID);
  return {...run, lease_nonce:attempt.nonce, lease_hash:digest, lease_expires:attempt.artifact_token_expires};
}

// Retain final logs and plan JSON against the same attempt. A bounded request
// is rejected explicitly rather than silently truncated.
export async function upstreamPostResultArtifact(request: Request, env: ControlEnv, run: Run, kind: string): Promise<Response> {
  if (request.method !== "PUT" || !["plan-json-output", "plan-log", "apply-log"].includes(kind)) throw new HttpError(404, "Not found");
  if (!run.lease_nonce || !run.lease_hash) throw new HttpError(409, "Attempt lease is unavailable");
  const phase = kind === "apply-log" ? "apply" : "plan";
  const allowed = phase === "plan" ? ["planning", "planned", "apply_queued", "applying", "applied", "failed", "state_diverged"] : ["applying", "applied", "failed", "state_diverged"];
  if (!allowed.includes(run.status)) throw new HttpError(409, "Attempt is no longer eligible");
  // Pro-zone request bodies are capped at 100 MiB. Use a unique immutable
  // candidate so overlapping retries cannot overwrite an accepted receipt.
  const length = Number(request.headers.get("content-length"));
  if (!request.body || !Number.isSafeInteger(length) || length < 1 || length > 100 * 1024 * 1024) {
    throw new HttpError(413, "Artifact exceeds the 100 MiB transfer limit");
  }
  const slot = kind === "plan-json-output" ? "upstream_json" : "log";
  const digestColumn = slot === "log" ? "log_sha256" : "upstream_json_digest";
  const key = `${run.id}/${slot}/${phase}/${run.lease_nonce}/${crypto.randomUUID()}`;
  // The journal exists before the object write, making crash-after-write
  // candidates discoverable without exposing or deleting committed receipts.
  await env.DB.prepare("INSERT INTO upstream_artifact_uploads (object_key,run_id,phase,nonce,expires_at,status)" +
    " VALUES (?,?,?,?,unixepoch()+3600,'writing')").bind(key,run.id,phase,run.lease_nonce).run();
  const digestState = createHash("sha256");
  let count = 0;
  const hashed = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      count += chunk.byteLength;
      if (count > length) throw new Error("Artifact length exceeded its declaration");
      digestState.update(chunk);
      controller.enqueue(chunk);
    },
    flush() { if (count !== length) throw new Error("Artifact length differs from its declaration"); },
  }));
  const fixed = new FixedLengthStream(length);
  let accepted = false;
  try {
    await Promise.all([
      hashed.pipeTo(fixed.writable),
      env.ARTIFACTS.put(key, fixed.readable, {onlyIf:{etagDoesNotMatch:"*"}}),
    ]);
    const digest = digestState.digest("hex");
    const receipt = await env.DB.prepare(`UPDATE run_attempts SET ${slot}_key=CASE WHEN ${digestColumn} IS NULL THEN ? ELSE ${slot}_key END,` +
      ` ${digestColumn}=COALESCE(${digestColumn}, ?) WHERE run_id=? AND phase=? AND nonce=?` +
      ` AND (${digestColumn} IS NULL OR ${digestColumn}=?) AND EXISTS (SELECT 1 FROM upstream_artifact_uploads u` +
      ` WHERE u.object_key=? AND u.status='writing' AND u.expires_at>unixepoch())` +
      ` AND EXISTS (SELECT 1 FROM managed_runs r JOIN workspaces w ON w.id=r.workspace_id` +
      ` WHERE r.id=run_attempts.run_id AND run_attempts.artifact_token_hash=? AND run_attempts.artifact_token_expires>unixepoch()` +
      ` AND r.status IN (${allowed.map(() => "?").join(",")}) AND w.deleted_at IS NULL` +
      ` AND ((r.lease_nonce=run_attempts.nonce AND r.lease_hash=run_attempts.artifact_token_hash AND r.lease_expires>unixepoch())` +
      (env.CONFIGURE_ENABLED === "true" ? ` OR (run_attempts.phase='apply' AND r.status='applied' AND run_attempts.apply_retired_at > unixepoch()-120)` : "") +
      ` OR (run_attempts.phase='plan' AND r.status<>'planning' AND run_attempts.upstream_has_changes IS NOT NULL` +
      ` AND ((r.plan_digest IS NOT NULL AND r.plan_digest=run_attempts.upstream_plan_digest)` +
      ` OR (r.plan_only=1 AND r.status='applied' AND r.has_changes=run_attempts.upstream_has_changes))))) RETURNING ${slot}_key AS object_key`)
      .bind(key,digest,run.id,phase,run.lease_nonce,digest,key,run.lease_hash,...allowed);
    const clearJournal = env.DB.prepare("DELETE FROM upstream_artifact_uploads WHERE object_key=? AND EXISTS" +
      " (SELECT 1 FROM run_attempts WHERE run_id=? AND phase=? AND nonce=? AND (log_key=? OR upstream_json_key=?))")
      .bind(key,run.id,phase,run.lease_nonce,key,key);
    const result = await env.DB.batch([receipt,clearJournal]);
    const stored = result[0].results[0] as {object_key:string} | undefined;
    if (!stored) throw new HttpError(409, "Artifact or attempt changed");
    accepted = stored.object_key === key;
  } finally {
    if (!accepted) {
      // Keep a durable deleting tombstone even after a successful immediate
      // cleanup; the scheduled sweep handles interruption and late writes.
      const claim = await env.DB.prepare("UPDATE upstream_artifact_uploads SET status='deleting', expires_at=unixepoch()" +
        " WHERE object_key=? AND NOT EXISTS (SELECT 1 FROM run_attempts a" +
        " WHERE a.log_key=upstream_artifact_uploads.object_key OR a.upstream_json_key=upstream_artifact_uploads.object_key)" +
        " RETURNING object_key").bind(key).first();
      if (claim) await env.ARTIFACTS.delete(key);
    }
  }
  return new Response(null,{status:204});
}

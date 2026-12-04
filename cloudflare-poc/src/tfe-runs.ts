import { resolveVcsConfiguration, runVcsMetadata } from "./vcs";
import { createHmac } from "node:crypto";
import { plaintext } from "./envelope";
import { body, equalSecret, HttpError, json, now, record, string } from "./http";
import { admitConfiguredRun, changeRun, configureColumns, configureJoin, managedRunStatus, runByID, type Run } from "./runs";
import { runEvents } from "./run-events";
import type { ControlEnv } from "./control";

type Permission = "read" | "state-read" | "plan" | "apply" | "cancel" | "discard";
type TfeRun = Run & { discarded?: number; plan_only?: number; has_changes?: number | null };
export type RunAuthorization = (workspaceID: string, permission: Permission) => Promise<void>;

const runID = /^run-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const phaseID = /^(plan|apply)-([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/;

function runStatus(run: TfeRun): string {
  if (run.discarded) return "discarded";
  const managedStatus = managedRunStatus(run);
  if (managedStatus === "configuring") return "applying";
  if (managedStatus === "failed") return "errored";
  if (managedStatus === "cancelled") return "canceled";
  if (run.status === "applied" && (run.plan_only === 1 || (run.configuration_version_id && run.has_changes === 0))) return "planned_and_finished";
  if (run.status === "apply_queued") return "confirmed";
  if (run.status === "failed" || run.status === "state_diverged") return "errored";
  if (run.status === "cancelled") return "canceled";
  return run.status;
}

function phaseStatus(run: Run, phase: "plan" | "apply"): string {
  if (phase === "plan") {
    if (run.status === "queued") return "pending";
    if (run.status === "planning") return "running";
    if (run.status === "cancelled") return "canceled";
    if (run.status === "failed" && !run.plan_digest) return "errored";
    return "finished";
  }
  if (["queued", "planning", "planned"].includes(run.status)) return "unreachable";
  if (run.status === "apply_queued") return "pending";
  if (runStatus(run) === "applying") return "running";
  if (run.configure_status === "failed") return "errored";
  if (run.configure_status === "cancelled") return "canceled";
  if (run.status === "applied") return runStatus(run) === "planned_and_finished" ? "unreachable" : "finished";
  if (run.status === "cancelled") return "canceled";
  return run.status === "state_diverged" ? "errored" : "unreachable";
}

async function runDocument(env: ControlEnv, run: TfeRun, authorize: RunAuthorization) {
  const id = run.id.slice(4);
  const planned = run.status === "planned" && run.plan_digest !== null && run.plan_only !== 1 && run.has_changes !== 0;
  const cancellable = ["queued", "planning", "planned", "apply_queued", "applying"].includes(run.status);
  const permitted = async (permission: Permission): Promise<boolean> => {
    try { await authorize(run.workspace_id, permission); return true; }
    catch (error) {
      if (error instanceof HttpError && [403, 404].includes(error.status)) return false;
      throw error;
    }
  };
  const [canApply, canCancel, canDiscard] = await Promise.all([
    permitted("apply"), permitted("cancel"), permitted("discard"),
  ]);
  return { data: { id: run.id, type: "runs", attributes: {
    ...await runVcsMetadata(env,run),
    status: runStatus(run), "created-at": new Date(run.created_at * 1000).toISOString(),
    "updated-at": new Date(run.updated_at * 1000).toISOString(),
    "plan-only": run.plan_only === 1,
    "save-plan": run.save_plan === 1,
    "has-changes": run.has_changes === null || run.has_changes === undefined ? null : Boolean(run.has_changes),
    actions: { "is-confirmable": planned, "is-cancelable": cancellable, "is-discardable": planned },
    permissions: { "can-apply": planned && canApply, "can-cancel": cancellable && canCancel,
      "can-discard": planned && canDiscard },
  }, relationships: {
    workspace: { data: { id: run.workspace_id, type: "workspaces" } },
    "configuration-version": { data: run.configuration_version_id ? {id:run.configuration_version_id,type:"configuration-versions"} : null },
    plan: { data: { id: "plan-" + id, type: "plans" } },
    apply: { data: { id: "apply-" + id, type: "applies" } },
  } } };
}

// OpenTofu reads workspace history when a run remains pending long enough to
// display its queue position. Keep the upstream newest-first pagination wire.
export async function listWorkspaceRuns(request: Request, env: ControlEnv, workspaceID: string,
  authorize: RunAuthorization): Promise<Response> {
  await authorize(workspaceID, "read");
  const params = new URL(request.url).searchParams;
  const integer = (name: string, fallback: number) => {
    const raw = params.get(name);
    if (raw === null) return fallback;
    if (!/^\s*[+-]?\d+\s*$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new HttpError(422, "Invalid pagination");
    return Number(raw);
  };
  const requestedSize = integer("page[size]", 20), requestedPage = integer("page[number]", 1);
  const size = requestedSize < 1 ? 20 : Math.min(requestedSize, 100);
  const page = Math.max(1, requestedPage);
  const offset = Math.min((page - 1) * size, Number.MAX_SAFE_INTEGER);
  const configureEnabled = env.CONFIGURE_ENABLED === "true";
  const [counts, selected] = await env.DB.batch([
    env.DB.prepare("SELECT count(*) AS total FROM managed_runs WHERE workspace_id=?").bind(workspaceID),
    env.DB.prepare("SELECT r.*" + (configureEnabled ? ", " + configureColumns : "") +
      " FROM managed_runs r" + (configureEnabled ? configureJoin : "") +
      " WHERE r.workspace_id=? ORDER BY r.created_at DESC,r.id DESC LIMIT ? OFFSET ?").bind(workspaceID,size,offset),
  ]);
  const total = (counts.results[0] as {total:number}).total;
  const data = await Promise.all((selected.results as unknown as TfeRun[]).map(async run => (await runDocument(env, run, authorize)).data));
  return json({data,meta:{pagination:{"current-page":page,"page-size":size,"total-count":total,"total-pages":Math.ceil(total/size)}}});
}

function logSignature(env: ControlEnv, runID: string, phase: string, expires: number): string {
  if (!env.GRANT_SIGNING_KEY || env.GRANT_SIGNING_KEY.length < 32) throw new HttpError(503, "Log signer unavailable");
  return createHmac("sha256", env.GRANT_SIGNING_KEY).update(["tfe-log-v1", runID, phase, expires].join("\n")).digest("base64url");
}

// Signed raw log requests must be dispatched before bearer authentication.
export async function tfeLogRoute(request: Request, env: ControlEnv, path: string,
  authorize?: RunAuthorization): Promise<Response> {
  const match = /^\/api\/(?:tfe\/v2|v2)\/(plans|applies)\/(plan|apply)-([a-f0-9-]{36})(?:~(\d{10})~([A-Za-z0-9_-]{43}))?\/log$/.exec(path);
  if (!match || request.method !== "GET" || (match[1] === "plans") !== (match[2] === "plan")) throw new HttpError(404, "Not found");
  const url = new URL(request.url);
  const expiry = Number(match[4] ?? url.searchParams.get("expires"));
  const token = match[5] ?? url.searchParams.get("token") ?? "";
  const id = "run-" + match[3];
  if (!runID.test(id)) throw new HttpError(404, "Not found");
  if (authorize && !match[5] && !url.searchParams.has("token")) {
    const run = await runByID(env, id);
    await authorize(run.workspace_id, "read");
  } else if (!Number.isSafeInteger(expiry) || expiry <= now() || expiry > now() + 25 * 60 * 60 ||
      !equalSecret(token, logSignature(env, id, match[2], expiry))) {
    throw new HttpError(403, "Invalid or expired log grant");
  }
  const receipt = await env.DB.prepare("SELECT log_key, log_transfer_id, log_plain_size FROM run_attempts WHERE run_id = ? AND phase = ?")
    .bind(id, match[2]).first<{ log_key: string | null; log_transfer_id: string | null; log_plain_size: number | null }>();
  const object = receipt?.log_key ? await env.ARTIFACTS.head(receipt.log_key) : null;
  const run = await runByID(env, id);
  const configure = match[2] === "apply" ? run.configure_id : null;
  let finished = match[2] === "plan" ? !["queued", "planning"].includes(run.status) :
    ["applied", "failed", "cancelled", "state_diverged"].includes(managedRunStatus(run));
  const segments: { key: string; size: number; transferID?: string }[] = [];
  if (object && receipt?.log_key) {
    const size = receipt.log_transfer_id ? receipt.log_plain_size : object.size;
    if (!size || !Number.isSafeInteger(size)) throw new HttpError(503, "Log metadata is unavailable");
    segments.push({ key: receipt.log_key, size, transferID: receipt.log_transfer_id ?? undefined });
  }
  if (configure) {
    // Wait for the apply prefix before exposing configure bytes. The final
    // apply log can arrive after handoff and valid clients reuse byte offsets.
    const applyPending = !object && Boolean(await env.DB.prepare(
      "SELECT 1 FROM run_attempts WHERE run_id=? AND phase='apply' AND artifact_token_expires>unixepoch()",
    ).bind(id).first());
    finished = finished && !applyPending;
    if (!applyPending) {
      const configureLog = await env.DB.prepare(
        "SELECT x.object_key, x.size FROM configure_artifacts x JOIN configure_attempts a ON a.id=x.attempt_id" +
        " WHERE a.run_id=? AND x.kind='log' ORDER BY a.created_at DESC LIMIT 1",
      ).bind(configure).first<{ object_key: string; size: number }>();
      if (configureLog?.size) segments.push({ key: configureLog.object_key, size: configureLog.size });
    }
  }
  const offset = Number(url.searchParams.get("offset") ?? "0");
  const limit = Number(url.searchParams.get("limit") ?? "0");
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 0) {
    throw new HttpError(422, "Invalid log offset or limit");
  }
  const headers = { "content-type": "text/plain; charset=utf-8", "cache-control": "private, no-store" };
  if (!segments.length) {
    const empty = finished ? new Uint8Array([2, 3]) : new Uint8Array();
    return new Response(empty.slice(offset, limit ? offset + limit : undefined), { headers });
  }
  // go-tfe counts STX and ETX in the next offset. Use a single pair for
  // the concatenated byte stream, and issue a separate range on each object.
  const size = segments.reduce((total, segment) => total + segment.size, 0);
  let prefix = offset === 0;
  let suffix = finished && offset <= size + 1 && (!limit || size + 1 < offset + limit);
  let skip = Math.max(0, offset - 1), budget = limit ? limit - Number(prefix) : Number.MAX_SAFE_INTEGER;
  const ranges: { segment: typeof segments[number]; offset: number; count: number }[] = [];
  for (const segment of segments) {
    if (skip >= segment.size) { skip -= segment.size; continue; }
    if (budget === 0) break;
    const count = Math.min(budget, segment.size - skip);
    ranges.push({ segment, offset: skip, count });
    budget -= count;
    skip = 0;
  }
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let remaining = 0;
  async function openNextRange(): Promise<void> {
    const { segment, count, offset: rangeOffset } = ranges.shift()!;
    const stored = await env.ARTIFACTS.get(segment.key,
      segment.transferID ? undefined : { range: { offset: rangeOffset, length: count } });
    if (!stored) throw new HttpError(503, "Log content is unavailable");
    let stream = stored.body;
    if (segment.transferID) {
      const transfer = await env.DB.prepare(
        "SELECT wrapped_key FROM upstream_artifact_transfers WHERE id=? AND run_id=? AND committed_at IS NOT NULL",
      ).bind(segment.transferID, id).first<{ wrapped_key: string }>();
      if (!transfer) { await stream.cancel(); throw new HttpError(503, "Log key is unavailable"); }
      const response = await env.BROKER.fetch("https://broker/unwrap", {
        method: "POST", body: JSON.stringify({ context: segment.transferID, wrapped: transfer.wrapped_key }),
      });
      if (!response.ok) { await stream.cancel(); throw new HttpError(503, "Log key broker unavailable"); }
      const key = await response.json<{ key: string }>();
      stream = plaintext(stream, key.key, segment.size);
    }
    reader = stream.getReader();
    skip = segment.transferID ? rangeOffset : 0;
    remaining = count;
  }
  // Open the first selected range before returning headers so missing content
  // or a failed key broker is still reported as an HTTP error.
  if (ranges.length) await openNextRange();
  const framed = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (prefix) { prefix = false; controller.enqueue(new Uint8Array([2])); return; }
      if (!reader && ranges.length) await openNextRange();
      if (reader) {
        for (;;) {
          const next = await reader.read();
          if (next.done) throw new Error("Truncated log content");
          if (skip >= next.value.byteLength) { skip -= next.value.byteLength; continue; }
          const chunk = next.value.subarray(skip, Math.min(next.value.byteLength, skip + remaining));
          skip = 0;
          remaining -= chunk.byteLength;
          controller.enqueue(chunk);
          if (remaining === 0) {
            await reader.cancel();
            reader = undefined;
          }
          return;
        }
      }
      if (suffix) { suffix = false; controller.enqueue(new Uint8Array([3])); return; }
      controller.close();
    },
    async cancel() { await reader?.cancel(); },
  });
  return new Response(framed, { headers });
}

// Callers authorize against the resolved workspace. No caller-supplied digest
// reaches the approval transition: it uses the stored, reviewed plan digest.
export async function tfeRunRoutes(request: Request, env: ControlEnv, path: string,
  authorize: RunAuthorization, actor: string, tokenHash?: string): Promise<Response> {
  const parts = path.replace(/^\/api\/(?:tfe\/v2|v2)\//, "").split("/");
  if (parts.length === 3 && ["plans", "applies"].includes(parts[0]) && parts[2] === "log" && request.method === "GET") {
    return tfeLogRoute(request, env, path, authorize);
  }
  if (parts.length === 3 && parts[0] === "plans" && parts[2] === "json-output" && request.method === "GET") {
    const matched=phaseID.exec(parts[1]);
    const id=matched?.[1] === "plan" ? "run-"+matched[2] : runID.test(parts[1]) ? parts[1] : null;
    if (!id) throw new HttpError(404,"Plan not found");
    const run=await runByID(env,id);
    // Structured plan output embeds full state and variables.
    await authorize(run.workspace_id,"state-read");
    const receipt=await env.DB.prepare("SELECT upstream_json_key AS key, upstream_json_transfer_id AS transfer_id," +
      " upstream_json_plain_size AS plain_size FROM run_attempts WHERE run_id=? AND phase='plan'")
      .bind(id).first<{key:string|null;transfer_id:string|null;plain_size:number|null}>();
    if (!receipt?.key) throw new HttpError(404,"JSON plan output not available");
    const stored=await env.ARTIFACTS.get(receipt.key);
    if (!stored) throw new HttpError(404,"JSON plan output not available");
    let stream=stored.body;
    if (receipt.transfer_id) {
      const transfer=await env.DB.prepare("SELECT wrapped_key FROM upstream_artifact_transfers WHERE id=? AND run_id=? AND committed_at IS NOT NULL")
        .bind(receipt.transfer_id,id).first<{wrapped_key:string}>();
      if (!transfer || !receipt.plain_size) {await stream.cancel();throw new HttpError(503,"Plan output key unavailable");}
      const response=await env.BROKER.fetch("https://broker/unwrap",{method:"POST",body:JSON.stringify({context:receipt.transfer_id,wrapped:transfer.wrapped_key})});
      if (!response.ok) {await stream.cancel();throw new HttpError(503,"Plan output key broker unavailable");}
      const material=await response.json<{key:string}>();
      stream=plaintext(stream,material.key,receipt.plain_size);
    }
    return new Response(stream,{headers:{"content-type":"application/json","cache-control":"private, no-store"}});
  }
  if (parts.length === 3 && parts[0] === "runs" && runID.test(parts[1]) && parts[2] === "run-events" && request.method === "GET") {
    const run = await runByID(env, parts[1]);
    await authorize(run.workspace_id, "read");
    return runEvents(env, run);
  }
  if (parts.length === 1 && parts[0] === "runs" && request.method === "POST") {
    const clone = new Request(request.url, { method: "POST", headers: request.headers, body: request.clone().body });
    const data = record((await body(clone)).data);
    const relationships = record(data.relationships);
    const workspace = record(record(relationships.workspace).data);
    const workspaceID = string(workspace.id, /^ws-[a-f0-9-]{36}$/, "workspace id");
    if (workspace.type !== "workspaces") throw new HttpError(422, "Invalid workspace relationship");
    await authorize(workspaceID, "plan");
    const attrs = record(data.attributes ?? {});
    const ref = attrs["vcs-ref"] === undefined ? "" : string(attrs["vcs-ref"], /^[a-zA-Z0-9_.@/+%=-]{1,255}$/, "VCS ref");
    if (ref && relationships["configuration-version"]) throw new HttpError(422,"Specify either a VCS ref or a configuration version");
    const resolved = !relationships["configuration-version"] ? await resolveVcsConfiguration(env,workspaceID,ref) : null;
    if (ref && !resolved) throw new HttpError(422,"VCS ref requires a linked workspace");
    const created = await admitConfiguredRun(request, env, workspaceID, actor, tokenHash, resolved?.id);
    const result = await created.json<{ data: { id: string } }>();
    return json(await runDocument(env, await runByID(env, result.data.id), authorize), 201);
  }
  if (parts.length === 2 && parts[0] === "runs" && runID.test(parts[1]) && request.method === "GET") {
    const run = await runByID(env, parts[1]);
    await authorize(run.workspace_id, "read");
    return json(await runDocument(env, run, authorize));
  }
  if (parts.length === 2 && ["plans", "applies"].includes(parts[0]) && request.method === "GET") {
    const match = phaseID.exec(parts[1]);
    if (!match || (parts[0] === "plans" ? match[1] !== "plan" : match[1] !== "apply")) throw new HttpError(404, "Not found");
    const run = await runByID(env, "run-" + match[2]);
    await authorize(run.workspace_id, "read");
    const phase = match[1] as "plan" | "apply";
    const attributes: Record<string, unknown> = { status: phaseStatus(run, phase) };
    const changes = (run as TfeRun).has_changes;
    if (phase === "plan" && changes !== null && changes !== undefined) attributes["has-changes"] = Boolean(changes);
    if (phase === "plan") {
      const jsonReceipt=await env.DB.prepare("SELECT upstream_json_key FROM run_attempts WHERE run_id=? AND phase='plan'")
        .bind(run.id).first<{upstream_json_key:string|null}>();
      attributes["has-json-output"]=Boolean(jsonReceipt?.upstream_json_key);
      if (jsonReceipt?.upstream_json_key) attributes["json-output"]=new URL(path+"/json-output",env.PUBLIC_URL ?? request.url).href;
    }
    const expires = now() + 25 * 60 * 60;
    const url = new URL(path + "~" + expires + "~" + logSignature(env, run.id, phase, expires) + "/log", env.PUBLIC_URL ?? request.url);
    attributes["log-read-url"] = url.href;
    return json({ data: { id: parts[1], type: parts[0], attributes } });
  }
  if (parts.length === 4 && parts[0] === "runs" && runID.test(parts[1]) && parts[2] === "actions" && request.method === "POST") {
    const action = parts[3];
    if (action !== "apply" && action !== "cancel" && action !== "discard") throw new HttpError(404, "Not found");
    const run = await runByID(env, parts[1]);
    await authorize(run.workspace_id, action);
    if (request.body) {
      const input = record(await body(request));
      if (input.comment !== undefined && typeof input.comment !== "string") throw new HttpError(422, "Invalid comment");
    }
    if (action === "discard") {
      const discarded = await env.DB.prepare("UPDATE managed_runs SET status = 'cancelled', discarded = 1, updated_at = ?" +
        " WHERE id = ? AND status = 'planned' AND EXISTS (SELECT 1 FROM workspaces w" +
        " WHERE w.id = managed_runs.workspace_id AND (w.lock_owner = 'run:' || managed_runs.id" +
        " OR (managed_runs.save_plan = 1 AND w.lock_owner IS NULL)))" +
        " AND (? NOT LIKE 'usr-%' OR EXISTS (SELECT 1 FROM identity_grants g" +
        " JOIN identity_tokens t ON t.principal_id = g.principal_id" +
        " WHERE g.principal_id = ? AND g.workspace_id = managed_runs.workspace_id AND g.capability = 'run:cancel'" +
        " AND t.token_hash = ? AND t.revoked_at IS NULL AND t.expires_at > unixepoch())) RETURNING id")
        .bind(now(), run.id, actor, actor, tokenHash ?? null).first();
      if (!discarded) throw new HttpError(409, "Run cannot be discarded");
      return json(await runDocument(env, await runByID(env, run.id), authorize));
    }
    if (action === "apply" && !run.plan_digest) throw new HttpError(409, "Reviewed plan is unavailable");
    const native = new Request(request.url, { method: "POST", headers: { "content-type": "application/json" },
      body: action === "apply" ? JSON.stringify({ "plan-digest": run.plan_digest }) : undefined });
    await changeRun(native, env, run, action, actor, tokenHash);
    return json(await runDocument(env, await runByID(env, run.id), authorize));
  }
  throw new HttpError(404, "Not found");
}

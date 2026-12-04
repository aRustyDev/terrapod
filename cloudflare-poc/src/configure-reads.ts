import { createHmac } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { readConfigureArtifact } from "./configure";
import { equalSecret, HttpError, json, now } from "./http";
import type { ControlEnv } from "./control";

const signedLog = /^\/api\/(?:v1|terrapod\/v1)\/configures\/((?:cfg|run)-[a-f0-9-]{36})~(\d{10})~([A-Za-z0-9_-]{43})\/log$/;
const logLifetime = 25 * 60 * 60;
const logHeaders = { "content-type": "text/plain; charset=utf-8", "cache-control": "private, no-store" };
const eventHeaders = { "content-type": "application/x-ndjson", "cache-control": "private, no-store" };

function logSignature(env: ControlEnv, id: string, expires: number): string {
  if (!env.GRANT_SIGNING_KEY || env.GRANT_SIGNING_KEY.length < 32) throw new HttpError(503, "Log signer unavailable");
  return createHmac("sha256", env.GRANT_SIGNING_KEY).update(["configure-log-v1", id, expires].join("\n")).digest("base64url");
}

export function configureLogURL(request: Request, env: ControlEnv, id: string): string {
  const expires = now() + logLifetime;
  return new URL(`/api/v1/configures/${id}~${expires}~${logSignature(env, id, expires)}/log`, env.PUBLIC_URL ?? request.url).href;
}

function integer(value: string | null, fallback: number, label: string): number {
  const number = value === null ? fallback : Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new HttpError(422, "Invalid " + label);
  return number;
}

async function* lines(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let partial = "";
  for await (const chunk of stream) {
    partial += decoder.decode(chunk, { stream: true });
    let start = 0, newline = partial.indexOf("\n");
    while (newline >= 0) {
      yield partial.slice(start, newline + 1);
      start = newline + 1;
      newline = partial.indexOf("\n", start);
    }
    partial = partial.slice(start);
    if (partial.length > 2 * 1024 * 1024) throw new Error("Configure artifact line exceeds the limit");
  }
  partial += decoder.decode();
  if (partial) yield partial;
}

function streamLines(source: AsyncGenerator<string>, transform: (line: string) => string | null,
  offset = 0, limit = Number.MAX_SAFE_INTEGER): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (limit > 0) {
        const next = await source.next();
        if (next.done) break;
        const line = transform(next.value);
        if (line === null) continue;
        const bytes = encoder.encode(line);
        const start = Math.min(offset, bytes.byteLength);
        offset -= start;
        if (start === bytes.byteLength) continue;
        const chunk = bytes.subarray(start, start + limit);
        limit -= chunk.byteLength;
        controller.enqueue(chunk);
        return;
      }
      await source.return(undefined);
      controller.close();
    },
    async cancel() { await source.return(undefined); },
  });
}

export async function serveConfigureLog(request: Request, env: ControlEnv, id: string): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const offset = integer(params.get("offset"), 0, "log offset");
  const limit = integer(params.get("limit"), 0, "log limit") || Number.MAX_SAFE_INTEGER;
  const format = params.get("format") ?? "raw";
  if (format !== "raw" && format !== "plain") throw new HttpError(422, "Invalid log format");
  const receipt = await env.DB.prepare(
    "SELECT x.object_key,x.size FROM configure_artifacts x JOIN configure_attempts a ON a.id=x.attempt_id" +
    " WHERE a.run_id=? AND x.kind='log' ORDER BY a.created_at DESC LIMIT 1",
  ).bind(id).first<{ object_key: string; size: number }>();
  if (!receipt || (format === "raw" && offset >= receipt.size)) return new Response("", { headers: logHeaders });
  if (format === "raw") {
    const object = await env.ARTIFACTS.get(receipt.object_key, { range: { offset, length: Math.min(limit, receipt.size - offset) } });
    if (!object) throw new HttpError(410, "Configure log unavailable");
    return new Response(object.body, { headers: logHeaders });
  }
  const log = await env.ARTIFACTS.get(receipt.object_key);
  if (!log) throw new HttpError(410, "Configure log unavailable");
  let legacy = false;
  const formatted = streamLines(lines(log.body), line => {
    const stripped = stripVTControlCharacters(line);
    if (stripped.trimEnd() === "#terrapod-host-log v1") { legacy = true; return null; }
    if (stripped.trimEnd() === "#terrapod-host-log v2") { legacy = false; return null; }
    return legacy ? stripped.replace(/^[^|\r\n]*\| ?/, "") : stripped;
  }, offset, limit);
  return new Response(formatted, { headers: logHeaders });
}

export async function signedConfigureLogRoute(request: Request, env: ControlEnv, path: string): Promise<Response | null> {
  const match = signedLog.exec(path);
  if (!match || request.method !== "GET") return null;
  const [, id, expiry, signature] = match;
  const expires = Number(expiry);
  if (expires <= now() || expires > now() + logLifetime || !equalSecret(signature, logSignature(env, id, expires))) {
    throw new HttpError(403, "Invalid or expired configure log grant");
  }
  const run = await env.DB.prepare("SELECT r.id FROM configure_runs r JOIN workspaces w ON w.id=r.workspace_id" +
    " WHERE (r.id=? OR r.parent_run_id=?) AND w.deleted_at IS NULL").bind(id, id).first<{ id: string }>();
  if (!run && id.startsWith("run-")) {
    const parent = await env.DB.prepare("SELECT 1 FROM managed_runs r JOIN workspaces w ON w.id=r.workspace_id" +
      " WHERE r.id=? AND w.deleted_at IS NULL").bind(id).first();
    if (parent) return new Response("", { headers: logHeaders });
  }
  if (!run) throw new HttpError(404, "Configure run not found");
  return serveConfigureLog(request, env, run.id);
}

interface HostEvent {
  kind?: string; host?: string; seq?: number; at?: number; task?: string; action?: string;
  task_uuid?: string; play?: string; ignored?: boolean; msg?: string; payload?: { msg?: string }; payload_ref?: number;
}

function parseEvent(line: string): HostEvent {
  try {
    const value = JSON.parse(line);
    return value && typeof value === "object" ? value : {};
  } catch { return {}; }
}

export async function serveConfigureEvents(request: Request, env: ControlEnv, workspaceID: string, id: string,
  kind: "failures" | "stream" | "payloads"): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const host = params.get("host");
  if (host !== null && !/^[A-Za-z0-9_.-]{1,255}$/.test(host)) throw new HttpError(422, "Invalid host");
  const artifact = await readConfigureArtifact(env, workspaceID, id, kind === "payloads" ? "payloads" : "events").catch(error => {
    if (kind === "failures" && error instanceof HttpError && error.status === 404) return null;
    throw error;
  });
  if (kind === "payloads" || (kind === "stream" && !host)) return new Response(artifact!.body, { headers: eventHeaders });
  if (kind === "stream") return new Response(
    streamLines(lines(artifact!.body!), line => parseEvent(line).host === host ? line : null), { headers: eventHeaders },
  );
  const size = Math.min(Math.max(1, integer(params.get("page[size]"), 100, "page size")), 100);
  const page = Math.max(1, integer(params.get("page[number]"), 1, "page number"));
  const offset = (page - 1) * size;
  let total = 0;
  const data = [];
  if (artifact?.body) for await (const line of lines(artifact.body)) {
    const event = parseEvent(line);
    if ((event.kind !== "failed" && event.kind !== "unreachable") ||
        typeof event.host !== "string" || (host !== null && event.host !== host)) continue;
    const index = total++;
    if (index < offset || data.length >= size) continue;
    const message = event.msg ?? event.payload?.msg;
    data.push({ id: id + "-" + index, type: "run-host-events", attributes: {
      host: event.host, kind: event.kind, "task-name": event.task ?? null, "task-action": event.action ?? null,
      "task-uuid": event.task_uuid ?? null, "play-name": event.play ?? null, ignored: Boolean(event.ignored),
      message: typeof message === "string" ? stripVTControlCharacters(message).slice(0, 2000) : null,
      "payload-ref": event.payload_ref ?? null, sequence: event.seq ?? null,
      "created-at": typeof event.at === "number" && Number.isFinite(event.at) && Math.abs(event.at) <= 8.64e12 ?
        new Date(event.at * 1000).toISOString() : null,
    } });
  }
  return json({ data, meta: { pagination: { "current-page": page, "page-size": size, "total-count": total, "total-pages": Math.ceil(total / size) } } });
}

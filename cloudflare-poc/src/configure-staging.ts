import { createHash } from "node:crypto";
import {
  cancelConfigure, configureRunner, createConfigure, expireUnstartedConfigures, getConfigure, readConfigureArtifact,
} from "./configure";
import { body, HttpError, json, record, requireBearer, string } from "./http";

type Env = Parameters<typeof createConfigure>[0] & { CONFIGURE_STAGING_TOKEN: string };

const digestPattern = /^[a-f0-9]{64}$/;
const workspacePattern = /^ws-[a-f0-9-]{36}$/;
const maxArchiveBytes = 8 * 1024 * 1024;

function archiveKey(workspace: string, sha256: string): string {
  return `configure-inputs/${workspace}/${sha256}.tar.gz`;
}

async function putArchive(request: Request, env: Env, workspace: string, sha256: string): Promise<Response> {
  if (!request.body || Number(request.headers.get("content-length")) > maxArchiveBytes) {
    throw new HttpError(413, "Archive exceeds the fixture limit");
  }
  const reader = request.body.getReader();
  const checksum = createHash("sha256");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxArchiveBytes) throw new HttpError(413, "Archive exceeds the fixture limit");
      checksum.update(value);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (!size || checksum.digest("hex") !== sha256) throw new HttpError(422, "Archive SHA-256 mismatch");
  await env.ARTIFACTS.put(archiveKey(workspace, sha256), Buffer.concat(chunks, size), {
    httpMetadata: { contentType: "application/gzip" },
    onlyIf: { etagDoesNotMatch: "*" },
  });
  return new Response(null, { status: 204 });
}

async function handle(request: Request, env: Env): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  const path = pathname.split("/").slice(1);
  if (pathname === "/healthz" && request.method === "GET") return new Response(null, { status: 204 });
  if (path[0] === "api" && path[1] === "v1" && path[2] === "configure-runner") {
    return await configureRunner(request, env, path) ?? new Response(null, { status: 404 });
  }
  requireBearer(request, env.CONFIGURE_STAGING_TOKEN);
  if (pathname === "/api/v1/fixture/workspaces" && request.method === "POST") {
    const id = `ws-${crypto.randomUUID()}`;
    await env.DB.prepare("INSERT INTO workspaces (id,name,created_at) VALUES (?, ?, unixepoch())").bind(id, id).run();
    return json({ id }, 201);
  }
  if (path[0] !== "api" || path[1] !== "v1" || path[2] !== "fixture" || path[3] !== "workspaces" ||
      !workspacePattern.test(path[4] ?? "")) {
    throw new HttpError(404, "Fixture route not found");
  }
  const workspace = path[4];
  const scope = await env.DB.prepare("SELECT latest_version FROM workspaces WHERE id=? AND deleted_at IS NULL")
    .bind(workspace).first();
  if (!scope) throw new HttpError(404, "Fixture workspace not found");
  if (path.length === 7 && path[5] === "archives" && request.method === "PUT") {
    return putArchive(request, env, workspace, string(path[6], digestPattern, "archive digest"));
  }
  if (path.length === 6 && path[5] === "state-versions" && request.method === "GET") {
    const count = await env.DB.prepare("SELECT count(*) AS count FROM state_versions WHERE workspace_id=?")
      .bind(workspace).first<number>("count");
    return json({ count });
  }
  if (path.length === 6 && path[5] === "runs" && request.method === "POST") {
    const input = await body(request);
    const spec = record(input.spec);
    const digest = string(spec.archiveSha256, digestPattern, "archive digest");
    const key = archiveKey(workspace, digest);
    if (!await env.ARTIFACTS.head(key)) throw new HttpError(422, "Upload the pinned archive first");
    const pool = env.CONFIGURE_POOL_ID;
    if (!pool) throw new HttpError(503, "Configure pool is not configured");
    const id = await createConfigure(env, workspace, "staging-operator", {
      pool,
      archiveKey: key,
      spec: spec as Parameters<typeof createConfigure>[3]["spec"],
      deadlineSeconds: 300,
    });
    return json({ id }, 201);
  }
  if (path.length === 8 && path[5] === "runs" && path[7] === "cancel" && request.method === "POST") {
    if (!await getConfigure(env, workspace, path[6])) throw new HttpError(404, "Fixture run not found");
    await cancelConfigure(env, workspace, path[6]);
    return new Response(null, { status: 204 });
  }
  if (path[5] === "runs" && request.method === "GET") {
    if (path.length === 7) {
      const run = await getConfigure(env, workspace, path[6]);
      if (run) return json(run);
    }
    if (path.length === 9 && path[7] === "artifacts" && ["log", "events", "payloads"].includes(path[8])) {
      return readConfigureArtifact(env, workspace, path[6], path[8] as "log" | "events" | "payloads");
    }
  }
  throw new HttpError(404, "Fixture route not found");
}

export default {
  async scheduled(_event, env) {
    await expireUnstartedConfigures(env);
  },
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      console.error(JSON.stringify({ event: "configure.staging_request_failed" }));
      return json({ error: "Configure request failed" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;

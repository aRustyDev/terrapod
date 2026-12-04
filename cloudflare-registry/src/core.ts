import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";

export interface RegistryEnv {
  DB: D1Database;
  ARTIFACTS: R2Bucket;
  STAGING: R2Bucket;
  AUTH_TOKENS: string;
  GRANT_KEY: string;
  CACHE_ONLY?: string;
  UPSTREAM?: Fetcher;
  UPSTREAMS?: string;
  OCI_UPSTREAMS?: string;
  OCI_UPSTREAM_AUTH?: string;
  OCI_ATTESTATION_POLICIES?: string;
  BLOCK_UPSTREAM?: string;
  VERIFY?: Fetcher;
}

export interface Principal {
  id: string;
  role: "read" | "write" | "admin";
  labels?: Record<string, string>;
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function equals(first: string, second: string): boolean {
  const a = Buffer.from(first);
  const b = Buffer.from(second);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function principal(
  request: Request,
  env: RegistryEnv,
  scheme: "bearer" | "basic" | "either" = "bearer",
): Promise<Principal> {
  const header = request.headers.get("authorization") ?? "";
  const [kind, value] = header.split(" ", 2);
  let token: string | undefined;
  if (value && value.length <= 1024) {
    if (scheme !== "basic" && kind.toLowerCase() === "bearer") token = value;
    if (scheme !== "bearer" && kind.toLowerCase() === "basic") {
      const decoded = Buffer.from(value, "base64").toString("utf8");
      const delimiter = decoded.indexOf(":");
      if (delimiter >= 0) token = decoded.slice(delimiter + 1);
    }
  }
  if (!token) throw new HttpError(401, "Authentication required");
  if (!env.AUTH_TOKENS) throw new HttpError(503, "Authorization unavailable");
  const hashed = createHash("sha256").update(token).digest("hex");
  const callers = JSON.parse(env.AUTH_TOKENS) as Record<string, Principal>;
  const entry = Object.entries(callers).find(([digest]) => equals(digest, hashed));
  const caller = entry?.[1];
  if (!caller || !["read", "write", "admin"].includes(caller.role) || !caller.id) {
    throw new HttpError(401, "Authentication required");
  }
  return caller;
}

function grantSignature(env: RegistryEnv, resource: string, expires: string): string {
  if (!/^[a-f0-9]{64}$/.test(env.GRANT_KEY ?? "")) throw new HttpError(503, "Download grants unavailable");
  return createHmac("sha256", Buffer.from(env.GRANT_KEY, "hex"))
    .update("registry-download-v1\n").update(resource).update("\n").update(expires).digest("hex");
}

export async function downloadURL(request: Request, env: RegistryEnv, key: string): Promise<string> {
  const resource = Buffer.from(key).toString("base64url");
  const expires = String(Math.floor(Date.now() / 1000) + 300);
  const url = new URL("/registry-objects/" + resource, request.url);
  url.searchParams.set("expires", expires);
  url.searchParams.set("signature", grantSignature(env, resource, expires));
  if (key.endsWith(".tar.gz") || key.endsWith(".tgz")) url.searchParams.set("archive", "tar.gz");
  return url.toString();
}

export async function objectRoute(request: Request, env: RegistryEnv): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/registry-objects/")) return null;
  const match = /^\/registry-objects\/([a-zA-Z0-9_-]{1,1400})$/.exec(url.pathname);
  const expires = url.searchParams.get("expires") ?? "";
  const signature = url.searchParams.get("signature") ?? "";
  if (!match || (request.method !== "GET" && request.method !== "HEAD") ||
      !/^\d{10}$/.test(expires) || Number(expires) <= Math.floor(Date.now() / 1000) ||
      !equals(grantSignature(env, match[1], expires), signature)) {
    throw new HttpError(404, "Artifact not found");
  }

  const key = Buffer.from(match[1], "base64url").toString();
  const metadata = await env.ARTIFACTS.head(key);
  if (!metadata) throw new HttpError(404, "Artifact not found");
  const headers = new Headers({
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "Content-Length": String(metadata.size),
    ETag: metadata.httpEtag,
    "Referrer-Policy": "no-referrer",
  });
  if (metadata.httpMetadata?.contentType) headers.set("Content-Type", metadata.httpMetadata.contentType);
  if (request.method === "HEAD") return new Response(null, { headers });
  let range: {offset: number; length: number} | undefined;
  const rangeHeader = request.headers.get("range");
  if (rangeHeader) {
    const parts = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    const start = parts?.[1] ? Number(parts[1]) : Math.max(0, metadata.size - Number(parts?.[2]));
    const end = parts?.[1] && parts[2] ? Math.min(Number(parts[2]), metadata.size - 1) : metadata.size - 1;
    if (!parts || (!parts[1] && !parts[2]) || !Number.isSafeInteger(start) || start > end) {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${metadata.size}` } });
    }
    range = {offset: start, length: end - start + 1};
    headers.set("Content-Range", `bytes ${start}-${end}/${metadata.size}`);
    headers.set("Content-Length", String(range.length));
  }
  const file = await env.ARTIFACTS.get(key, { range, onlyIf: { etagMatches: metadata.etag } });
  if (!file || !("body" in file)) throw new HttpError(404, "Artifact not found");
  return new Response(file.body, {headers, status: range ? 206 : 200});
}

const partSize = 8 * 1024 * 1024;
const defaultLimit = 512 * 1024 * 1024;

export async function stageBody(
  body: ReadableStream<Uint8Array> | null,
  bucket: R2Bucket,
  key: string,
  options: { maxBytes?: number; expectedSha256?: string; contentType?: string } = {},
): Promise<{ key: string; size: number; sha256: string; etag: string }> {
  const reader = body?.getReader();
  const hash = createHash("sha256");
  const buffer = new Uint8Array(partSize);
  const parts: R2UploadedPart[] = [];
  const maxBytes = options.maxBytes ?? defaultLimit;
  const httpMetadata = options.contentType ? { contentType: options.contentType } : undefined;
  let upload: R2MultipartUpload | undefined;
  let size = 0;
  let buffered = 0;
  try {
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength + size > maxBytes) throw new HttpError(413, "Artifact exceeds its upload limit");
      size += value.byteLength;
      hash.update(value);
      let offset = 0;
      while (offset < value.byteLength) {
        if (buffered === partSize) {
          upload ??= await bucket.createMultipartUpload(key, {httpMetadata});
          parts.push(await upload.uploadPart(parts.length + 1, buffer));
          buffered = 0;
        }
        const count = Math.min(partSize - buffered, value.byteLength - offset);
        buffer.set(value.subarray(offset, offset + count), buffered);
        buffered += count;
        offset += count;
      }
    }
    const sha256 = hash.digest("hex");
    if (options.expectedSha256 && !equals(sha256, options.expectedSha256)) {
      throw new HttpError(400, "Artifact digest mismatch");
    }
    let stored: R2Object;
    if (upload) {
      parts.push(await upload.uploadPart(parts.length + 1, buffer.subarray(0, buffered)));
      stored = await upload.complete(parts);
    } else {
      stored = await bucket.put(key, buffer.subarray(0, buffered), {httpMetadata, sha256});
    }
    return { key, size, sha256, etag: stored.etag };
  } catch (error) {
    await Promise.allSettled([reader?.cancel(), upload?.abort()]);
    throw error;
  } finally {
    reader?.releaseLock();
  }
}

export function sealed(env: RegistryEnv): boolean {
  return env.CACHE_ONLY !== "false";
}

export async function upstreamFetch(env: RegistryEnv, url: URL, init?: RequestInit): Promise<Response> {
  if (sealed(env)) throw new HttpError(404, "Artifact is not cached and the registry is sealed. Warm it before sealing.");
  const allowed = new Set((env.UPSTREAMS ?? "").split(",").map(origin => origin.trim()));
  if (url.protocol !== "https:" || url.username || url.password || !allowed.has(url.origin)) {
    throw new HttpError(403, "Upstream is not allowed");
  }
  if (!env.UPSTREAM) throw new HttpError(503, "Upstream transport is unavailable");
  return env.UPSTREAM.fetch(new Request(url, { ...init, redirect: "manual" }));
}

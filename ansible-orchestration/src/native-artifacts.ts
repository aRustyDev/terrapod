import { HttpError, type Node } from "./contracts";
import { resolveFixture } from "./fixture";
import { runnerAttempt, type Runner } from "./runner";
import type { NativeRunner } from "./native-worker";
import type { Controller, ControllerAdapters } from "./store";

const kinds = new Set(["log", "events", "payloads"]);
const maxArtifact = 2 * 1024 * 1024;

export interface NativeEnv {
  NATIVE_INPUTS?: string;
  NATIVE_IMAGE?: string;
  NATIVE_RUNNER?: DurableObjectNamespace<NativeRunner>;
}

function inputs(env: NativeEnv) {
  if (!env.NATIVE_INPUTS || !env.NATIVE_IMAGE?.match(/^registry\.cloudflare\.com\/.+@sha256:[a-f0-9]{64}$/)) {
    throw new HttpError(503, "Native fixture inputs unavailable");
  }
  return JSON.parse(env.NATIVE_INPUTS) as { archive: string; source: string; inventoryDigest: string };
}

export function nativeResolver(env: NativeEnv): ControllerAdapters["resolve"] {
  if (!env.NATIVE_INPUTS) return resolveFixture;
  return async (actor, selectors) => {
    if (selectors.credentials.length) throw new HttpError(422, "This native fixture accepts no credential references");
    const base = await resolveFixture(actor, selectors);
    const pinned = inputs(env);
    return { ...base, source: pinned.source, inventory: { ...base.inventory, digest: pinned.inventoryDigest }, image: env.NATIVE_IMAGE! };
  };
}

function active(node: Node, now: number) {
  if (node.status !== "running" || !node.attempt || node.attempt.expiresAt <= now) {
    throw new HttpError(409, "Attempt is not active");
  }
}

async function readArtifact(request: Request) {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxArtifact) throw new HttpError(413, "Artifact exceeds the fixture limit");
      chunks.push(part.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

function key(attempt: string, kind: string, digest: string) {
  return `attempts/${attempt}/${kind}/${digest}`;
}

export async function nativeRunnerRoute(ctx: Controller, env: NativeEnv & { ARTIFACTS: R2Bucket },
                                       runner: Runner, request: Request, path: string[]) {
  if (!env.NATIVE_INPUTS || path[0] !== "attempts" || !path[1]) return;
  const archive = path.length === 3 && path[2] === "archive" && request.method === "GET";
  const upload = path.length === 4 && path[2] === "artifacts" && kinds.has(path[3]) && request.method === "PUT";
  if (!archive && !upload) return;
  const { launch, node } = await runnerAttempt(ctx, runner, path[1]);
  active(node, ctx.now);
  const pinned = inputs(env);
  if (node.job?.source !== pinned.source || node.job.image !== env.NATIVE_IMAGE) throw new HttpError(409, "Pinned native inputs unavailable");
  if (archive) return new Response(Uint8Array.from(atob(pinned.archive), character => character.charCodeAt(0)), {
    headers: { "content-type": "application/gzip", "cache-control": "no-store" },
  });
  const kind = path[3], bytes = await readArtifact(request);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const digest = Array.from(hash, value => value.toString(16).padStart(2, "0")).join("");
  await env.ARTIFACTS.put(key(path[1], kind, digest), bytes);
  await ctx.mutateLaunch(launch.id, "attempt.artifact", current => {
    const claimed = current.nodes.find(item => item.id === node.id);
    if (!claimed || claimed.attempt?.id !== path[1] || claimed.attempt.runner !== runner.id) throw new HttpError(404, "Attempt not found");
    active(claimed, ctx.now);
    const prior = claimed.nativeArtifacts?.[kind];
    if (prior && prior.digest !== digest) throw new HttpError(409, "Artifact already recorded");
    if (prior) return false;
    claimed.nativeArtifacts = { ...claimed.nativeArtifacts, [kind]: { digest, size: bytes.byteLength } };
    return true;
  });
  return new Response(null, { status: 204 });
}

export async function nativePublicRoute(ctx: Controller, env: NativeEnv & { ARTIFACTS: R2Bucket },
                                       request: Request, path: string[]) {
  if (!env.NATIVE_INPUTS || path[0] !== "launches" || !path[1]) return;
  if (path.length === 4 && path[2] === "actions" && path[3] === "dispatch-container" && request.method === "POST") {
    const launch = await ctx.getLaunch(path[1]);
    await ctx.require(launch.workspace, "run:apply");
    if (!launch.nodes.some(node => node.status === "queued" && node.job?.pool === "fixture-pool")) {
      throw new HttpError(409, "Launch has no runnable Container job");
    }
    if (!env.NATIVE_RUNNER) throw new HttpError(503, "Container binding unavailable");
    await env.NATIVE_RUNNER.getByName(launch.id).start(launch.id);
    return new Response(null, { status: 202 });
  }
  if (path.length === 5 && path[2] === "artifacts" && kinds.has(path[4]) && request.method === "GET") {
    const launch = await ctx.getLaunch(path[1]);
    await ctx.require(launch.workspace, "run:read");
    const node = launch.nodes.find(item => item.id === path[3]);
    const artifact = node?.nativeArtifacts?.[path[4]];
    if (!artifact || !node?.attempt || !node.result) throw new HttpError(404, "Artifact not found");
    const stored = await env.ARTIFACTS.get(key(node.attempt.id, path[4], artifact.digest));
    if (!stored || stored.size !== artifact.size) throw new HttpError(404, "Artifact not found");
    return new Response(stored.body, { headers: {
      "content-type": "application/octet-stream", "content-length": String(artifact.size), "cache-control": "private, no-store",
      "x-content-type-options": "nosniff", "x-artifact-sha256": artifact.digest,
    } });
  }
}

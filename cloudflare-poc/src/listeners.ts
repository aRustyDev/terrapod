import { createHash, X509Certificate } from "node:crypto";
import { body, HttpError, integer, json, now, string } from "./http";
import { claimAttempt, privateToken, type Run } from "./runs";
import type { ControlEnv } from "./control";
import { activeListener, renewListener } from "./listener-enrollment";
import { claimListenerConfigure, configureJobName, configureListenerPool, configureListenerRun, configureQueued } from "./configure-listener";

interface Listener {
  id: string;
  namespace: string;
  fingerprint: string;
  public_key: string;
}

const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const route = new RegExp("^/api/(?:v1|terrapod/v1)/listeners/(listener-" + uuid + ")/(.+)$");
const runRoute = new RegExp("^runs/(run-" + uuid + ")(?:/(runner-token|job-launched))?$");
const fingerprintPattern = /^[a-f0-9]{64}$/;
const clockSkew = 60;
const encoder = new TextEncoder();

export async function registerListener(request: Request, env: ControlEnv): Promise<Response> {
  const input = await body(request, 8192);
  const namespace = string(input.namespace, /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/, "Kubernetes namespace");
  const pem = string(input.certificate, /^-----BEGIN CERTIFICATE-----[\s\S]{1,4096}-----END CERTIFICATE-----\s*$/, "listener certificate");
  let cert: X509Certificate;
  try { cert = new X509Certificate(pem); } catch { throw new HttpError(422, "Invalid listener certificate"); }
  const expires = Math.floor(Date.parse(cert.validTo) / 1000);
  if (cert.publicKey.asymmetricKeyType !== "ed25519" ||
      !(Date.parse(cert.validFrom) <= Date.now()) || expires <= now()) {
    throw new HttpError(422, "A current Ed25519 certificate is required");
  }
  const fingerprint = createHash("sha256").update(cert.raw).digest("hex");
  const id = "listener-" + crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO private_listeners (id, namespace, fingerprint, public_key, expires_at) VALUES (?, ?, ?, ?, ?)" +
    " ON CONFLICT(fingerprint) DO NOTHING",
  ).bind(id, namespace, fingerprint, cert.publicKey.export({ format: "der", type: "spki" }).toString("base64"), expires).run();
  const enrolled = await env.DB.prepare("SELECT id, namespace FROM private_listeners WHERE fingerprint = ?")
    .bind(fingerprint).first<{ id: string; namespace: string }>();
  if (enrolled?.namespace !== namespace) throw new HttpError(409, "Certificate is registered to another namespace");
  return json({ data: { id: enrolled.id, fingerprint } }, id === enrolled.id ? 201 : 200);
}

function requestFingerprint(request: Request): string {
  const direct = request.headers.get("x-terrapod-client-cert-fingerprint");
  if (direct && fingerprintPattern.test(direct)) return direct;
  const certificate = request.headers.get("x-terrapod-client-cert") ?? "";
  if (certificate.length > 6000) throw new HttpError(401, "Invalid listener certificate");
  try {
    const cert = new X509Certificate(Buffer.from(certificate, "base64"));
    return createHash("sha256").update(cert.raw).digest("hex");
  } catch {
    throw new HttpError(401, "Listener certificate required");
  }
}

async function authenticate(request: Request, env: ControlEnv, path: string, id: string): Promise<Listener> {
  const listener = await env.DB.prepare(
    "SELECT l.*, COALESCE(c.public_key, l.public_key) AS public_key FROM private_listeners l" +
    " LEFT JOIN listener_certificates c ON c.listener_id = l.id AND c.fingerprint = ? AND c.expires_at > unixepoch()" +
    " WHERE l.id = ? AND l.revoked = 0 AND (c.fingerprint IS NOT NULL OR (l.fingerprint = ? AND l.expires_at > unixepoch()))",
  ).bind(requestFingerprint(request), id, requestFingerprint(request)).first<Listener>();
  const timestamp = request.headers.get("x-terrapod-listener-timestamp") ?? "";
  const nonce = request.headers.get("x-terrapod-listener-nonce") ?? "";
  const signature = request.headers.get("x-terrapod-listener-signature") ?? "";
  if (!listener || !/^\d{10}$/.test(timestamp) || Math.abs(Number(timestamp) - now()) > clockSkew ||
      !/^[A-Za-z0-9_-]{32}$/.test(nonce) || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) {
    throw new HttpError(401, "Invalid listener proof");
  }
  const key = await crypto.subtle.importKey("spki", Buffer.from(listener.public_key, "base64"), "Ed25519", false, ["verify"]);
  const canonical = encoder.encode(["v1", request.method, path, timestamp, nonce].join("\n"));
  if (!await crypto.subtle.verify("Ed25519", key, Buffer.from(signature, "base64"), canonical)) {
    throw new HttpError(401, "Invalid listener proof");
  }
  const accepted = await env.DB.prepare(
    "INSERT INTO listener_nonces VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING nonce",
  ).bind(listener.id, nonce, Number(timestamp) + clockSkew + 1).first();
  if (!accepted) throw new HttpError(401, "Listener proof was already used");
  return listener;
}

function phase(run: Run): "plan" | "apply" {
  return ["applying", "applied", "state_diverged"].includes(run.status) ? "apply" : "plan";
}

// The listener builds its immutable Job from these upstream wire attributes.
// Carry the accepted run options, rather than letting the runner use defaults.
export function listenerRunAttributes(run: Run) {
  return { phase: phase(run), engine: "terraform", "execution-backend": "tofu", "engine-version": "1.12.4",
    "workspace-id": run.workspace_id, "timeout-minutes": 12, "resource-cpu": "250m", "resource-memory": "512Mi",
    "working-directory": run.working_directory, "plan-only": run.plan_only === 1,
    "target-addrs": JSON.parse(run.targets_json), "replace-addrs": JSON.parse(run.replacements_json),
    "is-destroy": run.is_destroy === 1, "refresh-only": run.refresh_only === 1, refresh: run.refresh !== 0 };
}

function jobName(run: Run): string {
  return "tprun-" + createHash("sha256").update(run.id.slice(4)).digest("hex").slice(0, 16) + "-" + phase(run);
}

function streamEvents(env: ControlEnv, listener: Listener, fingerprint: string, configurePool: string | null): Response {
  const closeAt = Date.now() + 25_000;
  const sentCancel = new Set<string>();
  let wasAvailable = false;
  let first = true;
  const emit = (event: string, data: object) => "event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n";
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!first) await scheduler.wait(2500);
      first = false;
      if (Date.now() >= closeAt) return controller.close();
      const authorized=await env.DB.prepare("SELECT 1 WHERE"+activeListener).bind(listener.id,fingerprint,fingerprint).first();
      if (!authorized) return controller.close();
      const [queued, cancelled] = configurePool ? await Promise.all([
        configureQueued(env, configurePool),
        env.DB.prepare("SELECT id, job_name FROM configure_runs WHERE listener_id=? AND listener_pool_id=?" +
          " AND status IN ('cancelled','failed') AND updated_at>=unixepoch()-1800 ORDER BY updated_at DESC LIMIT 50")
          .bind(listener.id, configurePool).all<{ id: string; job_name: string | null }>(),
      ]) : await Promise.all([
        env.DB.prepare(
          "SELECT 1 FROM managed_runs WHERE runner_policy IN ('private', 'either') AND status IN ('queued', 'apply_queued') LIMIT 1",
        ).first(),
        env.DB.prepare(
          "SELECT * FROM managed_runs WHERE lease_owner = ? AND status IN ('cancelled', 'state_diverged', 'failed')" +
          " AND updated_at >= unixepoch() - 1800 ORDER BY updated_at DESC LIMIT 50",
        ).bind(listener.id).all<Run>(),
      ]);
      let payload = ": keepalive\n\n";
      if (queued && !wasAvailable) payload += emit("run_available", {});
      wasAvailable = Boolean(queued);
      for (const run of cancelled.results) {
        if (sentCancel.has(run.id)) continue;
        const name = run.job_name ?? ("runner_policy" in run ? jobName(run) : configureJobName(run.id));
        payload += emit("cancel_job", { job_name: name, job_namespace: listener.namespace });
        // An unreported Job can appear after the first delete attempt.
        if (run.job_name) sentCancel.add(run.id);
      }
      controller.enqueue(encoder.encode(payload));
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
}

export async function listenerRoutes(request: Request, env: ControlEnv, path: string): Promise<Response> {
  const match = route.exec(path);
  if (!match) throw new HttpError(404, "Listener route not found");
  const listener = await authenticate(request, env, path, match[1]);
  const fingerprint = requestFingerprint(request);
  const action = match[2];
  if (action === "renew" && request.method === "POST") return renewListener(env, listener.id, requestFingerprint(request));
  if (action === "heartbeat" && request.method === "POST") {
    const input = await body(request, 4096);
    const capacity = integer(input.capacity, 1, 1000, "pool capacity");
    const active = integer(input.active_runs, 0, 1000, "active runs");
    const updated = await env.DB.prepare("UPDATE private_listeners SET heartbeat_at = ?, capacity = ?, active_runs = ? WHERE id = ? AND" + activeListener + " RETURNING id")
      .bind(now(), capacity, active, listener.id, listener.id, fingerprint, fingerprint).first();
    if (!updated) throw new HttpError(401, "Listener authorization changed");
    return new Response(null, { status: 204 });
  }
  const configurePool = await configureListenerPool(env, listener.id);
  if (configurePool && env.ANSIBLE_CONFIGURE_ENABLED !== "true") {
    throw new HttpError(409, "Configure agent pool is disabled");
  }
  if (action === "events" && request.method === "GET") return streamEvents(env, listener, fingerprint, configurePool);
  if (configurePool) {
    const scope = { id: listener.id, namespace: listener.namespace, fingerprint, pool: configurePool };
    if (action === "runs/next" && request.method === "GET") return claimListenerConfigure(env, scope);
    const configureRun = runRoute.exec(action);
    if (!configureRun) throw new HttpError(404, "Configure listener route not found");
    return configureListenerRun(request, env, scope, "cfg-" + configureRun[1].slice(4), configureRun[2]);
  }
  if (action === "runs/next" && request.method === "GET") {
    const claimed = await claimAttempt(env, listener.id, null, null, fingerprint);
    if (!claimed) return new Response(null, { status: 204 });
    return json({ data: { id: claimed.run.id, type: "runs", attributes: listenerRunAttributes(claimed.run) } });
  }
  const runMatch = runRoute.exec(action);
  if (!runMatch) throw new HttpError(404, "Listener route not found");
  const run = await env.DB.prepare("SELECT * FROM managed_runs WHERE id = ? AND lease_owner = ?")
    .bind(runMatch[1], listener.id).first<Run>();
  if (!run?.lease_nonce) throw new HttpError(404, "Listener does not own this attempt");
  if (runMatch[2] === "runner-token" && request.method === "POST") {
    const input = await body(request, 2048);
    if (!["planning", "applying"].includes(run.status) || input.phase !== phase(run) ||
        !run.lease_expires || run.lease_expires <= now()) throw new HttpError(409, "Attempt lease is inactive");
    const active = await env.DB.prepare("SELECT lease_nonce FROM managed_runs WHERE id = ? AND lease_owner = ? AND lease_nonce = ?" +
      " AND status IN ('planning','applying') AND lease_expires > unixepoch() AND" + activeListener)
      .bind(run.id,listener.id,run.lease_nonce,listener.id,fingerprint,fingerprint).first();
    if (!active) throw new HttpError(409,"Listener authorization or attempt lease changed");
    return Response.json({ token: privateToken(env, run.lease_nonce) }, { headers: { "cache-control": "no-store" } });
  }
  if (runMatch[2] === "job-launched" && request.method === "POST") {
    const input = await body(request, 2048);
    if (input.job_name !== jobName(run) || input.job_namespace !== listener.namespace) {
      throw new HttpError(422, "Job does not match the claimed attempt");
    }
    const result = await env.DB.prepare(
      "UPDATE managed_runs SET job_name = ?, job_namespace = ? WHERE id = ? AND lease_nonce = ?" +
      " AND status IN ('planning','applying') AND lease_expires > unixepoch() AND" + activeListener + " RETURNING id",
    ).bind(input.job_name, input.job_namespace, run.id, run.lease_nonce, listener.id, fingerprint, fingerprint).first();
    if (!result) throw new HttpError(409, "Attempt lease moved");
    return new Response(null, { status: 204 });
  }
  if (!runMatch[2] && request.method === "PATCH" && (await body(request)).status === "errored") {
    const updated = await env.DB.prepare(
      "UPDATE managed_runs SET status = CASE WHEN status = 'applying' THEN 'state_diverged' ELSE 'failed' END," +
      " updated_at = ? WHERE id = ? AND lease_nonce = ? AND status IN ('planning', 'applying')" +
      " AND lease_expires > unixepoch() AND" + activeListener + " RETURNING id",
    ).bind(now(), run.id, run.lease_nonce, listener.id, fingerprint, fingerprint).first();
    if (!updated) throw new HttpError(409,"Listener authorization or attempt lease changed");
    return new Response(null, { status: 204 });
  }
  throw new HttpError(404, "Listener route not found");
}

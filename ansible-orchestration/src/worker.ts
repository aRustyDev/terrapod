import { HttpError, identifier, json, resource, type Context, type Launch } from "./contracts";
import { fixtureRunner, fixtureUser, parseFixture, resolveFixture } from "./fixture";
import { authenticateTerraPod } from "./identity";
import { handleManual, prepareJob } from "./manual";
import { advanceWorkflow, handleWorkflow, prepareWorkflow } from "./workflows";
import { handleSchedules, reconcileSchedules } from "./schedules";
import { handleLifecycle, reconcileAttempts, stopEvent } from "./lifecycle";
import { nativePublicRoute, nativeResolver, nativeRunnerRoute, type NativeEnv } from "./native-artifacts";
import { credentialResolver, deliverCredentials, type CredentialEnv } from "./credentials";
import { handleRunner } from "./runner";
import { advanceJob, Controller, type ControllerAdapters } from "./store";

export { reconcileSchedules };

interface Env extends NativeEnv, CredentialEnv {
  DB: D1Database;
  ARTIFACTS: R2Bucket;
  FIXTURE_CREDENTIALS?: string;
  ANSIBLE_AUTH_MODE?: string;
}

const adapters: ControllerAdapters = {
  resolve: resolveFixture,
  prepare: (ctx, target, answers) => target.kind === "job-templates" ? prepareJob(ctx, target, answers) : prepareWorkflow(ctx, target, answers),
  advance: advanceLaunch,
};

function advanceLaunch(launch: Launch, now: number) {
  if (launch.status === "cancelling") {
    if (launch.nodes.every(node => node.status !== "cancelling")) launch.status = "cancelled";
    return;
  }
  if (launch.nodes.some(node => node.status === "reconciling")) {
    launch.status = "reconciling";
    return;
  }
  if (launch.status === "reconciling") launch.status = "running";
  if (launch.target.kind === "job-templates") advanceJob(launch);
  else advanceWorkflow(launch, now);
}

export { reconcileAttempts };

export async function expireApprovals(ctx: Context) {
  const due = await ctx.db.prepare(
    "SELECT id FROM ansible_launches WHERE status IN ('queued', 'running', 'awaiting-approval')" +
    " AND EXISTS (SELECT 1 FROM json_each(state, '$.nodes') AS node" +
    " WHERE json_extract(node.value, '$.status') = 'awaiting-approval' AND json_extract(node.value, '$.deadline') <= ?)" +
    " ORDER BY created_at, id LIMIT 16",
  ).bind(ctx.now).all<{ id: string }>();
  for (const { id } of due.results) {
    await ctx.mutateLaunch(id, "approval.expired", launch =>
      !["cancelling", "cancelled", "reconciling"].includes(launch.status) &&
      launch.nodes.some(node => node.status === "awaiting-approval" && node.deadline !== undefined && node.deadline <= ctx.now));
  }
}

function terraPodAuth(env: Env) {
  if (env.ANSIBLE_AUTH_MODE === "terrapod") return true;
  if (env.ANSIBLE_AUTH_MODE === undefined || env.ANSIBLE_AUTH_MODE === "fixture") return false;
  throw new HttpError(503, "Unsupported Ansible authentication mode");
}

export function controller(env: Env, actor: string, now: number | (() => number) = Date.now, tokenHash?: string) {
  const identity = terraPodAuth(env) ? { tokenHash } : undefined;
  return new Controller(env.DB, actor, now, { ...adapters, resolve: credentialResolver(env, nativeResolver(env)) }, identity);
}

export default {
  async fetch(request, env) {
    const pathname = new URL(request.url).pathname;
    try {
      if (pathname === "/readyz" && request.method === "GET") {
        if (terraPodAuth(env)) {
          await env.DB.batch([
            env.DB.prepare("SELECT token_hash FROM identity_tokens LIMIT 0"),
            env.DB.prepare("SELECT g.capability FROM identity_grants g JOIN workspaces w ON w.id = g.workspace_id WHERE w.deleted_at IS NULL LIMIT 0"),
          ]);
        } else parseFixture(env.FIXTURE_CREDENTIALS);
        await env.DB.prepare("SELECT 1 FROM ansible_launches LIMIT 1").first();
        return new Response(null, { status: 204 });
      }
      const api = "/api/v1/ansible/";
      const internal = "/internal/ansible/v1/";
      if (pathname.startsWith(api)) {
        const session = terraPodAuth(env) ? await authenticateTerraPod(env.DB, request) : null;
        const actor = session?.actor ?? await fixtureUser(request, parseFixture(env.FIXTURE_CREDENTIALS));
        const control = controller(env, actor, Date.now, session?.tokenHash);
        const path = pathname.slice(api.length).split("/");
        if (path.length === 3 && path[0] === "workspaces" && path[2] === "permissions" && request.method === "GET") {
          const workspace = identifier(path[1], "workspace id");
          const capabilities = await control.capabilities(workspace);
          if (!capabilities.includes("run:read")) throw new HttpError(403, "Workspace capability required");
          return json({ data: resource("ansible-permissions", workspace, {
            actor, capabilities, "container-dispatch": Boolean(env.NATIVE_RUNNER && env.NATIVE_INPUTS),
          }) });
        }
        const result = await handleManual(control, request, path) ?? await handleWorkflow(control, request, path) ?? await handleSchedules(control, request, path) ?? await handleLifecycle(control, request, path) ?? await nativePublicRoute(control, env, request, path);
        if (result) return result;
      }
      if (pathname.startsWith(internal)) {
        const path = pathname.slice(internal.length).split("/");
        if (path.length === 3 && path[0] === "attempts" && path[2] === "credentials" && request.method === "GET") return await deliverCredentials(env, request, identifier(path[1], "attempt id"));
        const runner = await fixtureRunner(request, parseFixture(env.FIXTURE_CREDENTIALS));
        const control = controller(env, "runner:" + runner.id);
        const result = await nativeRunnerRoute(control, env, runner, request, path) ?? await handleRunner(control, runner, request, path, stopEvent, env);
        if (result) return result;
      }
      throw new HttpError(404, "Route not found");
    } catch (error) {
      if (error instanceof HttpError) return json({ errors: [{ status: String(error.status), title: error.message }] }, error.status);
      console.error(JSON.stringify({ event: "ansible.request.failed", request: crypto.randomUUID() }));
      return json({ errors: [{ status: "503", title: "Controller unavailable" }] }, 503);
    }
  },
  async scheduled(event, env) {
    const control = controller(env, "system:clock", event.scheduledTime);
    await reconcileAttempts(control);
    await expireApprovals(control);
    await reconcileSchedules(control, event.scheduledTime);
  },
} satisfies ExportedHandler<Env>;

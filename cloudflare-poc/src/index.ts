import { isFixtureTransfer } from "./fixture-transfers";
import { scheduleDrift } from "./drift";
import { pollVcs, publishVcsStatuses, resolveVcsConfiguration, vcsEnabled } from "./vcs";
import { DurableObject } from "cloudflare:workers";
import { handle, sweepExpiredTransfers, type ControlEnv, type StateEvent, type Workspace } from "./control";
import { HttpError, json, now } from "./http";
import { autoConfirmRuns, expireRuns } from "./runs";
import { reapDeletedStates } from "./state-lifecycle";
import { expireDeletedWorkspaceStates } from "./deleted-workspaces";
import { reapConfigurationTransfers } from "./configuration-transfer";
import { reapUpstreamArtifactUploads } from "./upstream-artifact-cleanup";
import { reapUpstreamArtifactTransfers } from "./upstream-artifact-transfer";
import { reapExpiredOperatorReservations } from "./operator-state";
import { reapListenerRenewalReceipts } from "./listener-enrollment";
import { expireUnstartedConfigures } from "./configure";

interface WorkspaceListQuery {
  name: string;
  scope: string | null;
  size: number | null;
  offset: number;
}

interface WorkspaceListResult {
  count: number;
  rows: Workspace[];
}

export class WorkspaceLists extends DurableObject<ControlEnv> {
  private revision = -1;
  private readonly cache = new Map<string, WorkspaceListResult>();
  private readonly counts = new Map<string, number>();

  async list(query: WorkspaceListQuery): Promise<WorkspaceListResult> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const revision = await this.env.DB.prepare("SELECT revision FROM workspace_list_revision WHERE id = 1")
        .first<{ revision: number }>();
      if (!revision) throw new Error("Workspace list revision unavailable");
      if (revision.revision !== this.revision) {
        this.cache.clear();
        this.counts.clear();
        this.revision = revision.revision;
      }
      const key = JSON.stringify(query);
      const cached = this.cache.get(key);
      if (cached) return cached;

      const { name, scope, size, offset } = query;
      const countKey = JSON.stringify({ name, scope });
      const rememberedCount = this.counts.get(countKey);
      const [summary, rows] = await this.env.DB.batch<Workspace | { total: number; revision: number }>([
        this.env.DB.prepare(
          "SELECT revision, CASE WHEN revision = ? THEN ? ELSE" +
          " (SELECT count(*) FROM workspaces WHERE deleted_at IS NULL AND name LIKE ? AND (? IS NULL OR id = ?)) END AS total" +
          " FROM workspace_list_revision WHERE id = 1",
        ).bind(rememberedCount === undefined ? -1 : this.revision, rememberedCount ?? 0, name, scope, scope),
        this.env.DB.prepare("SELECT w.*, COALESCE((SELECT json_group_array(pool_id) FROM" +
          " (SELECT pool_id FROM workspace_pool_assignments WHERE workspace_id = w.id ORDER BY priority)), '[]') AS pool_ids_json" +
          " FROM workspaces w WHERE deleted_at IS NULL AND name LIKE ? AND (? IS NULL OR id = ?) ORDER BY name LIMIT ? OFFSET ?")
          .bind(name, scope, scope, size ?? -1, offset),
      ]);
      const { revision: actualRevision, total } = summary.results[0] as { revision: number; total: number };
      if (actualRevision !== this.revision) {
        this.cache.clear();
        this.counts.clear();
        this.revision = actualRevision;
      }
      if (this.counts.size >= 256 && !this.counts.has(countKey)) this.counts.delete(this.counts.keys().next().value!);
      this.counts.set(countKey, total);
      const result = { count: total, rows: rows.results as Workspace[] };
      if (result.rows.length <= 100) {
        if (this.cache.size >= 256) this.cache.delete(this.cache.keys().next().value!);
        this.cache.set(key, result);
      }
      return result;
    });
  }
}

export class StateEvents extends DurableObject<ControlEnv> {
  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/latest" && request.method === "GET") {
      return Response.json({ event: (await this.ctx.storage.get<StateEvent>("latest")) ?? null }, {
        headers: { "cache-control": "no-store" },
      });
    }
    if (path !== "/event" || request.method !== "POST") return new Response(null, { status: 404 });

    const event = await request.json<StateEvent>();
    await this.ctx.storage.transaction(async transaction => {
      const previous = await transaction.get<StateEvent>("latest");
      if (previous && previous.serial >= event.serial) return;
      await transaction.put("latest", event);
    });
    return new Response(null, { status: 204 });
  }
}

async function relay(env: ControlEnv): Promise<void> {
  const pending = await env.DB.prepare(
    "SELECT o.id, o.workspace_id, o.kind, o.created_at, sv.serial FROM outbox o JOIN state_versions sv ON sv.id = o.id" +
    " WHERE o.delivered_at IS NULL ORDER BY o.created_at, o.id LIMIT 50",
  ).all<StateEvent>();
  if (pending.results.length) {
    await env.OUTBOX.sendBatch(pending.results.map(message => ({ body: message })));
  }
}

async function dispatchRun(compute: Fetcher, id: string, phase: "plan" | "apply"): Promise<void> {
  const response = await compute.fetch("https://compute/run/" + id + "/" + phase, { method: "POST" });
  await response.body?.cancel();
  if (!response.ok) throw new Error("Runner dispatch was not accepted");
}

async function dispatchRuns(env: ControlEnv): Promise<void> {
  const compute = env.COMPUTE;
  if (!compute) return;
  const queued = await env.DB.prepare(
    "SELECT id, status FROM managed_runs WHERE status IN ('queued', 'apply_queued') AND runner_policy <> 'private'" +
    " ORDER BY created_at, id LIMIT 8",
  ).all<{ id: string; status: "queued" | "apply_queued" }>();
  await Promise.all(queued.results.map(run => dispatchRun(compute, run.id, run.status === "queued" ? "plan" : "apply")));
}

export default {
  async fetch(request, env, ctx) {
    if (env.MAINTENANCE_MODE === "true") {
      return Response.json({ errors: [{ status: "503", title: "Control plane temporarily unavailable" }] }, {
        status: 503, headers: { "content-type": "application/vnd.api+json", "retry-after": "60", "cache-control": "no-store" },
      });
    }
    try {
      if (env.FIXTURE_HTTP_TRANSFERS === "true" && env.COMPUTE && isFixtureTransfer(request)) {
        return env.COMPUTE.fetch(request);
      }
      const result = await handle(request, env);
      const pathname = new URL(request.url).pathname;
      if (result.ok && request.method === "POST" && /^\/api\/(?:v1|terrapod\/v1)\/(?:vcs-poll|vcs-events\/(?:github|gitlab))$/.test(pathname)) {
        ctx.waitUntil(pollVcs(env).then(() => Promise.all([dispatchRuns(env),publishVcsStatuses(env)]))
          .catch(() => console.error(JSON.stringify({event:"vcs.reconcile_failed"}))));
      }
      if (result.ok && request.method === "POST" && pathname.includes("/commit/") &&
          pathname.startsWith("/internal/transfers/")) {
        ctx.waitUntil(relay(env).catch(() => console.error(JSON.stringify({ event: "outbox.relay_failed" }))));
      }
      if (result.ok && request.method === "PUT" && /^\/internal\/runner\/runs\/run-[a-f0-9-]{36}\/plan$/.test(pathname)) {
        ctx.waitUntil(autoConfirmRuns(env).then(() => env.COMPUTE ? dispatchRuns(env) : undefined)
          .catch(() => console.error(JSON.stringify({ event: "runner.auto_confirm_failed" }))));
      }
      if (env.COMPUTE && result.ok && request.method === "POST" &&
          (pathname.endsWith("/managed-runs") || pathname.endsWith("/actions/apply"))) {
        const compute = env.COMPUTE;
        const phase = pathname.endsWith("/actions/apply") ? "apply" : "plan";
        ctx.waitUntil(result.clone().json<{ data: { id: string; attributes: { "runner-policy": string } } }>().then(
          ({ data }) => data.attributes["runner-policy"] === "private" ? undefined : dispatchRun(compute, data.id, phase),
        ).catch(() => console.error(JSON.stringify({ event: "runner.dispatch_failed" }))));
      }
      return result;
    } catch (error) {
      if (error instanceof HttpError) {
        return json({ errors: [{ status: String(error.status), title: error.message }] }, error.status);
      }
      // Keep tokens, upload URLs, raw SQL, and payload bytes out of operational logs.
      const requestId = crypto.randomUUID();
      console.error(JSON.stringify({ event: "request.failed", requestId, method: request.method }));
      return json({ errors: [{ status: "503", title: "Control plane unavailable", id: requestId }] }, 503);
    }
  },
  async scheduled(_controller, env) {
    if (env.MAINTENANCE_MODE === "true") return;
    if (env.CONFIGURE_ENABLED === "true") await expireUnstartedConfigures(env);
    await autoConfirmRuns(env);
    if (vcsEnabled(env)) {
      await pollVcs(env);
      await scheduleDrift(env, (_, id) => resolveVcsConfiguration(env, id));
      await publishVcsStatuses(env);
    }
    await expireDeletedWorkspaceStates(env);
    await Promise.all([expireRuns(env), relay(env), sweepExpiredTransfers(env), reapDeletedStates(env), reapConfigurationTransfers(env), reapUpstreamArtifactUploads(env), reapUpstreamArtifactTransfers(env), dispatchRuns(env), reapExpiredOperatorReservations(env), reapListenerRenewalReceipts(env),
      env.DB.prepare("DELETE FROM listener_nonces WHERE expires_at < unixepoch()").run()]);
  },
  async queue(batch, env) {
    if (env.MAINTENANCE_MODE === "true") {
      for (const message of batch.messages) message.retry();
      return;
    }
    for (const message of batch.messages) {
      try {
        const response = await env.STATE_EVENTS.getByName(message.body.workspace_id).fetch("https://events/event", {
          method: "POST",
          body: JSON.stringify(message.body),
        });
        if (!response.ok) throw new Error("State event rejected");
        await env.DB.prepare("UPDATE outbox SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL")
          .bind(now(), message.body.id).run();
        message.ack();
      } catch {
        message.retry();
      }
    }
  },
} satisfies ExportedHandler<ControlEnv, StateEvent>;

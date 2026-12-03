import { HttpError, json } from "./contracts";
import { fixtureRunner, fixtureUser, parseFixture, resolveFixture } from "./fixture";
import { handleManual, prepareJob } from "./manual";
import { handleRunner } from "./runner";
import { advanceJob, Controller, type ControllerAdapters } from "./store";

interface Env {
  DB: D1Database;
  ARTIFACTS: R2Bucket;
  FIXTURE_CREDENTIALS?: string;
}

const adapters: ControllerAdapters = { resolve: resolveFixture, prepare: prepareJob, advance: advanceJob };

export function controller(env: Env, actor: string, now = Date.now()) {
  return new Controller(env.DB, actor, now, adapters);
}

export default {
  async fetch(request, env) {
    const pathname = new URL(request.url).pathname;
    try {
      if (pathname === "/readyz" && request.method === "GET") {
        parseFixture(env.FIXTURE_CREDENTIALS);
        await env.DB.prepare("SELECT 1 FROM ansible_launches LIMIT 1").first();
        return new Response(null, { status: 204 });
      }
      const api = "/api/v1/ansible/";
      const internal = "/internal/ansible/v1/";
      if (pathname.startsWith(api)) {
        const actor = await fixtureUser(request, parseFixture(env.FIXTURE_CREDENTIALS));
        const result = await handleManual(controller(env, actor), request, pathname.slice(api.length).split("/"));
        if (result) return result;
      }
      if (pathname.startsWith(internal)) {
        const runner = await fixtureRunner(request, parseFixture(env.FIXTURE_CREDENTIALS));
        const result = await handleRunner(controller(env, "runner:" + runner.id), runner, request, pathname.slice(internal.length).split("/"));
        if (result) return result;
      }
      throw new HttpError(404, "Route not found");
    } catch (error) {
      if (error instanceof HttpError) return json({ errors: [{ status: String(error.status), title: error.message }] }, error.status);
      console.error(JSON.stringify({ event: "ansible.request.failed", request: crypto.randomUUID() }));
      return json({ errors: [{ status: "503", title: "Controller unavailable" }] }, 503);
    }
  },
} satisfies ExportedHandler<Env>;

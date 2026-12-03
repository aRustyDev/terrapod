import { HttpError, objectRoute, sealed, type RegistryEnv } from "./core";
import { moduleRoutes } from "./modules";
import { galaxyRoutes } from "./galaxy";
import { packageRoutes } from "./packages";
export { RegistryUpstream } from "./upstream";

export default {
  async fetch(request, env, ctx) {
    try {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/healthz" && request.method === "GET") {
        await env.DB.prepare("SELECT version FROM registry_schema").first();
        return Response.json({ ready: true, sealed: sealed(env) });
      }
      if (pathname === "/.well-known/terraform.json" && request.method === "GET") {
        return Response.json({ "modules.v1": "/api/tfe/v2/registry/modules/" });
      }
      const object = await objectRoute(request, env);
      if (object) return object;
      const module = await moduleRoutes(request, env);
      if (module) return module;
      const entrypoints = ctx.exports as unknown as { RegistryUpstream?: Fetcher };
      const upstream = env.UPSTREAM ?? (env.UPSTREAMS ? entrypoints.RegistryUpstream : undefined);
      const packageEnv = upstream ? { ...env, UPSTREAM: upstream } : env;
      const packageResult = await packageRoutes(request, packageEnv) ?? await galaxyRoutes(request, packageEnv);
      if (packageResult) return packageResult;
      throw new HttpError(404, "Route not found");
    } catch (error) {
      if (error instanceof HttpError) {
        return Response.json({ detail: error.message }, { status: error.status, headers: { "Cache-Control": "no-store" } });
      }
      console.error(JSON.stringify({ event: "registry.request_failed" }));
      return Response.json({ detail: "Registry unavailable" }, { status: 503 });
    }
  },
} satisfies ExportedHandler<RegistryEnv>;

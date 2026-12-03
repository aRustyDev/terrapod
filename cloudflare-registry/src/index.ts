import { binaryRoutes } from "./binaries";
import { HttpError, objectRoute, sealed, type RegistryEnv } from "./core";
import { galaxyRoutes } from "./galaxy";
import { moduleRoutes } from "./modules";
import { ociRoutes } from "./oci";
import { packageRoutes } from "./packages";
import { providerRoutes } from "./providers";

export { RegistryUpstream } from "./upstream";

export default {
  async fetch(request, bindings, ctx) {
    try {
      const entrypoints = ctx.exports as unknown as { RegistryUpstream?: Fetcher };
      const upstream = bindings.UPSTREAM ?? (bindings.UPSTREAMS ? entrypoints.RegistryUpstream : undefined);
      const env = upstream ? { ...bindings, UPSTREAM: upstream } : bindings;
      const pathname = new URL(request.url).pathname;
      if (pathname === "/healthz" && request.method === "GET") {
        await env.DB.prepare("SELECT version FROM registry_schema").first();
        return Response.json({ ready: true, sealed: sealed(env) });
      }
      if (pathname === "/.well-known/terraform.json" && request.method === "GET") {
        return Response.json({
          "modules.v1": "/api/tfe/v2/registry/modules/",
          "providers.v1": "/api/tfe/v2/registry/providers/",
        });
      }
      const result = await ociRoutes(request, env)
        ?? await objectRoute(request, env)
        ?? await moduleRoutes(request, env)
        ?? await providerRoutes(request, env)
        ?? await binaryRoutes(request, env)
        ?? await packageRoutes(request, env)
        ?? await galaxyRoutes(request, env);
      if (result) return result;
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

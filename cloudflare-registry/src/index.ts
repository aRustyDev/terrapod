import { HttpError, objectRoute, sealed, type RegistryEnv } from "./core";
import { moduleRoutes } from "./modules";
import { ociRoutes } from "./oci";

export default {
  async fetch(request, env) {
    try {
      const pathname = new URL(request.url).pathname;
      if (pathname.startsWith("/v2/")) {
        const oci = await ociRoutes(request, env);
        if (oci) return oci;
      }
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

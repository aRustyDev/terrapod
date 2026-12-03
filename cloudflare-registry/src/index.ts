import { HttpError, objectRoute, sealed, type RegistryEnv } from "./core";

export default {
  async fetch(request, env) {
    try {
      const pathname = new URL(request.url).pathname;
      if (pathname === "/healthz" && request.method === "GET") {
        await env.DB.prepare("SELECT version FROM registry_schema").first();
        return Response.json({ ready: true, sealed: sealed(env) });
      }
      const object = await objectRoute(request, env);
      if (object) return object;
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

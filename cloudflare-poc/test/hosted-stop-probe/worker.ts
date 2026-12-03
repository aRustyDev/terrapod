import { equalSecret } from "../../src/http";

// Temporary, isolated qualification-only dispatch probe. It has no R2 or D1
// binding and forwards only exact run/phase dispatches to the isolated compute.
export default {
  async fetch(request: Request, env: { COMPUTE: Fetcher; RUNNER: DurableObjectNamespace; PROBE_TOKEN: string }): Promise<Response> {
    if (!env.PROBE_TOKEN || !equalSecret(request.headers.get("authorization") ?? "", "Bearer " + env.PROBE_TOKEN)) {
      return new Response(null, { status: 403 });
    }
    const path = new URL(request.url).pathname;
    const identity = /^\/id\/(run-[a-f0-9-]{36})\/(plan|apply)$/.exec(path);
    if (request.method === "GET" && identity) {
      return Response.json({ id: env.RUNNER.idFromName(identity[1] + ":" + identity[2]).toString() });
    }
    if (request.method !== "POST" || !/^\/run\/run-[a-f0-9-]{36}\/(?:plan|apply)$/.test(path)) {
      return new Response(null, { status: 404 });
    }
    return env.COMPUTE.fetch("https://compute" + path, { method: "POST" });
  },
} satisfies ExportedHandler<{ COMPUTE: Fetcher; RUNNER: DurableObjectNamespace; PROBE_TOKEN: string }>;

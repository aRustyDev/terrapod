import { WorkerEntrypoint } from "cloudflare:workers";
import { sealed, type RegistryEnv } from "./core";

export class RegistryUpstream extends WorkerEntrypoint<RegistryEnv> {
  async fetch(request: Request): Promise<Response> {
    const { DB, BLOCK_UPSTREAM, UPSTREAMS } = this.env;
    await DB.prepare("UPDATE registry_upstream_attempts SET count = count + 1 WHERE id = 1").run();
    if (BLOCK_UPSTREAM === "true" || sealed(this.env)) {
      return new Response("Upstream transport blocked", { status: 503 });
    }
    const { protocol, origin, username, password } = new URL(request.url);
    const allowed = (UPSTREAMS ?? "").split(",").map(value => value.trim());
    if (protocol !== "https:" || username || password || !allowed.includes(origin) ||
        !["GET", "HEAD"].includes(request.method)) {
      return new Response("Upstream transport denied", { status: 403 });
    }
    return fetch(request, { redirect: "manual" });
  }
}

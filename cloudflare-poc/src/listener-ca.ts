import { DurableObject } from "cloudflare:workers";

interface SignerEnv {
  SIGNER: DurableObjectNamespace<ListenerSigner>;
  LISTENER_CA_CERT: string;
  LISTENER_CA_KEY: string;
  LISTENER_CA_TTL_SECONDS: string;
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (!((path === "/issue" && request.method === "POST") || (path === "/ready" && request.method === "GET"))) {
      return new Response(null, { status: 404 });
    }
    return env.SIGNER.getByName("signer").fetch(request);
  },
} satisfies ExportedHandler<SignerEnv>;

export class ListenerSigner extends DurableObject<SignerEnv> {
  async fetch(request: Request): Promise<Response> {
    const container = this.ctx.container;
    if (!container) return new Response(null, { status: 503 });
    await this.ctx.blockConcurrencyWhile(async () => {
      if (!container.running) {
        container.start({ enableInternet: false, env: { LISTENER_CA_CERT: this.env.LISTENER_CA_CERT,
          LISTENER_CA_KEY: this.env.LISTENER_CA_KEY, LISTENER_CA_TTL_SECONDS: this.env.LISTENER_CA_TTL_SECONDS } });
        await container.setInactivityTimeout(60_000);
      }
    });
    const port = container.getTcpPort(8080);
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        const probe = await port.fetch("http://container/healthz");
        if (probe.status === 204) {
          if (request.method === "GET") return new Response(null, { status: 204 });
          return port.fetch("http://container/issue", { method: "POST", body: request.body });
        }
      } catch {
        // The helper may not have opened its port yet.
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    return new Response(null, { status: 503 });
  }
}

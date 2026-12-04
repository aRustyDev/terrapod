import { DurableObject } from "cloudflare:workers";

interface Env { SAMLPOD: DurableObjectNamespace<SamlContainer> }

export class SamlContainer extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    const container = this.ctx.container;
    if (!container) return new Response(null, { status: 503 });
    const ready = await this.ctx.blockConcurrencyWhile(async () => {
      if (!container.running) container.start({ enableInternet: false });
      await container.setInactivityTimeout(60_000);
      const port = container.getTcpPort(8080);
      for (let attempt = 0; attempt < 40; attempt++) {
        try {
          if ((await port.fetch("http://container/healthz")).status === 204) return true;
        } catch { /* The process may still be starting. */ }
        await scheduler.wait(250);
      }
      return false;
    });
    if (!ready) return new Response(null, { status: 503 });
    const path = new URL(request.url).pathname;
    return container.getTcpPort(8080).fetch(new Request("http://container" + path, request));
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    if (request.method !== "POST" || !["/start", "/validate"].includes(pathname)) return new Response(null, { status: 404 });
    return env.SAMLPOD.getByName("saml").fetch(request);
  },
} satisfies ExportedHandler<Env>;

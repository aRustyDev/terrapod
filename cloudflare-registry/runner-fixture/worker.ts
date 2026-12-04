import { DurableObject } from 'cloudflare:workers';
import { runCheck, type CheckEnv } from './check';

interface Env extends CheckEnv {
  RUNNER: DurableObjectNamespace<RunnerContainer>;
  REGISTRY: Fetcher;
}

export class RunnerContainer extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    const container = this.ctx.container;
    if (!container) return new Response(null, { status: 503 });
    const port = container.getTcpPort(8080);
    const ready = await this.ctx.blockConcurrencyWhile(async () => {
      if (!container.running) container.start({ enableInternet: false });
      await container.setInactivityTimeout(60_000);
      for (let attempt = 0; attempt < 100; attempt++) {
        try {
          if ((await port.fetch('http://runner/healthz')).status === 204) return true;
        } catch { /* The image may still be starting. */ }
        await scheduler.wait(200);
      }
      return false;
    });
    if (!ready) return new Response(null, { status: 503 });
    return port.fetch(new Request('http://runner/check', request));
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return runCheck(request, env, body => env.RUNNER.getByName('registry-check').fetch(body),
      (resource, options) => env.REGISTRY.fetch(new Request(resource, options)));
  },
} satisfies ExportedHandler<Env>;

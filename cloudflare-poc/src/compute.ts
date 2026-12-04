import { DurableObject } from "cloudflare:workers";
import { equalSecret } from "./http";
import { fixtureConfigurationUpload, fixtureStateUpload } from "./sops-fixture-paths";

interface ComputeEnv {
  GATEWAY: DurableObjectNamespace<GatewayContainer>;
  RUNNER: DurableObjectNamespace<RunnerContainer>;
  FIXTURE_GATEWAY?: DurableObjectNamespace<FixtureGateway>;
  CONFIGURE?: DurableObjectNamespace<ConfigureContainer>;
  CONFIGURE_RUNNER_TOKEN?: string;
  CONTROL_URL: string;
  TRANSFER_TOKEN: string;
  RUNNER_TOKEN: string;
  TLS_CERT_PEM: string;
  TLS_KEY_PEM: string;
  OPERATOR_STATE_ENABLED?: string;
  UPSTREAM_ARTIFACTS_ENABLED?: string;
  CONTROL_PROXY_ENABLED?: string;
  MAINTENANCE_MODE?: string;
}

interface Assignment {
  run: string;
  phase: "plan" | "apply";
}

const gatewayPort = 8443;
const gatewayInternalPort = 8080;
const gatewayIdle = 60_000;
const tcpOptions: SocketOptions = { allowHalfOpen: true, secureTransport: "off" };

async function relay(front: Socket, back: Socket): Promise<void> {
  try {
    await back.opened;
    await Promise.all([front.readable.pipeTo(back.writable), back.readable.pipeTo(front.writable)]);
  } finally {
    await Promise.allSettled([front.close(), back.close()]);
  }
}

export class GatewayContainer extends DurableObject<ComputeEnv> {
  private active = 0;

  private async startGateway(container: NonNullable<DurableObjectState["container"]>): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      if (!container.running) {
        container.start({ enableInternet: true, env: {
          TP_CONTROL_URL: this.env.CONTROL_URL, TP_TRANSFER_TOKEN: this.env.TRANSFER_TOKEN,
          TP_TLS_CERT_PEM: this.env.TLS_CERT_PEM, TP_TLS_KEY_PEM: this.env.TLS_KEY_PEM,
          TP_LISTEN: "0.0.0.0:8443",
          ...(this.env.OPERATOR_STATE_ENABLED === "true" ? { TP_OPERATOR_STATE_ENABLED: "true", TP_INTERNAL_LISTEN: "0.0.0.0:8080" } : {}),
          ...(this.env.UPSTREAM_ARTIFACTS_ENABLED === "true" ? { TP_UPSTREAM_ARTIFACTS_ENABLED: "true" } : {}),
          ...(this.env.CONTROL_PROXY_ENABLED === "true" ? { TP_CONTROL_PROXY_ENABLED: "true" } : {}),
        } });
        console.log(JSON.stringify({ event: "terrapod.gateway.cold_start" }));
        await scheduler.wait(1000);
      }
    });
    await container.setInactivityTimeout(15 * 60_000);
  }

  status(): { running: boolean } {
    return { running: Boolean(this.ctx.container?.running) };
  }

  async connect(client: Socket): Promise<void> {
    if (this.env.MAINTENANCE_MODE === "true") {
      await client.close();
      return;
    }
    const container = this.ctx.container;
    if (!container) {
      await client.close();
      throw new Error("Gateway Container is not configured");
    }
    this.active += 1;
    try {
      await this.startGateway(container);
      const port = container.getTcpPort(gatewayPort);
      for (let attempt = 0; attempt < 40; attempt++) {
        const upstream = port.connect("10.0.0.1:" + gatewayPort, tcpOptions);
        const closed = upstream.closed.then(() => true, () => true);
        try {
          await upstream.opened;
          // The port can report open before the Container process accepts connections.
          if (await Promise.race([closed, scheduler.wait(250).then(() => false)])) {
            await scheduler.wait(250);
            continue;
          }
        } catch {
          await upstream.close().catch(() => undefined);
          await scheduler.wait(250);
          continue;
        }
        await relay(client, upstream);
        return;
      }
      throw new Error("Gateway port did not become ready");
    } finally {
      await client.close().catch(() => undefined);
      this.active -= 1;
      if (this.active === 0 && container.running) await this.ctx.storage.setAlarm(Date.now() + gatewayIdle);
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (this.env.MAINTENANCE_MODE === "true") return new Response(null, { status: 503 });
    const path = new URL(request.url).pathname;
    if (this.env.OPERATOR_STATE_ENABLED !== "true" || request.method !== "POST" ||
        !/^\/api\/(?:v1|terrapod\/v1)\/state-versions\/sv-[a-f0-9-]{36}\/actions\/rollback$/.test(path) ||
        request.headers.get("X-Terrapod-Internal") !== this.env.TRANSFER_TOKEN) return new Response(null, { status: 403 });
    const container = this.ctx.container;
    if (!container) return new Response(null, { status: 503 });
    this.active += 1;
    try {
      await this.startGateway(container);
      const port = container.getTcpPort(gatewayInternalPort);
      let ready = false;
      for (let attempt = 0; attempt < 40; attempt++) {
        try {
          const probe = await port.fetch("http://container/healthz", { headers: { "X-Terrapod-Internal": this.env.TRANSFER_TOKEN }, signal: AbortSignal.timeout(1000) });
          ready = probe.status === 204;
          await probe.body?.cancel();
          if (ready) break;
        } catch { /* retry only the readiness probe */ }
        await scheduler.wait(250);
      }
      if (!ready) return new Response(null, { status: 503 });
      return await port.fetch(new Request("http://container" + path, request));
    } finally {
      this.active -= 1;
      if (this.active === 0 && container.running) await this.ctx.storage.setAlarm(Date.now() + gatewayIdle);
    }
  }

  async alarm(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const container = this.ctx.container;
      if (this.active === 0 && container?.running) {
        await container.destroy();
        console.log(JSON.stringify({ event: "terrapod.gateway.idle_stop" }));
      }
    });
  }
}

// The workers.dev fixture terminates TLS at the Worker and uses the private
// Container HTTP port for short, signed uploads.
export class FixtureGateway extends DurableObject<ComputeEnv> {
  status(): { running: boolean } {
    return { running: Boolean(this.ctx.container?.running) };
  }

  async fetch(request: Request): Promise<Response> {
    const container = this.ctx.container;
    if (!container) return new Response(null, { status: 503 });
    await this.ctx.blockConcurrencyWhile(async () => {
      if (!container.running) {
        container.start({ enableInternet: true, env: {
          TP_CONTROL_URL: this.env.CONTROL_URL,
          TP_TRANSFER_TOKEN: this.env.TRANSFER_TOKEN,
          TP_LISTEN: "0.0.0.0:8080",
          // Enable the transfer binary’s same-origin staging path. The
          // deployment config supplies an HTTPS control origin.
          TP_ALLOW_LOCAL_HTTP: "true",
        } });
        await container.setInactivityTimeout(60_000);
      }
    });
    const port = container.getTcpPort(gatewayInternalPort);
    for (let attempt = 0; attempt < 40; attempt++) {
      let ready = false;
      try {
        const probe = await port.fetch("http://container/healthz", { signal: AbortSignal.timeout(1000) });
        ready = probe.status === 204;
        await probe.body?.cancel();
      } catch { /* Retry only the health probe. */ }
      if (ready) {
        const url = new URL(request.url);
        return port.fetch("http://container" + url.pathname + url.search, { method: "PUT", body: request.body });
      }
      await scheduler.wait(250);
    }
    return new Response(null, { status: 503 });
  }
}

export class RunnerContainer extends DurableObject<ComputeEnv> {
  async schedule(assignment: Assignment): Promise<void> {
    if (this.env.MAINTENANCE_MODE === "true") throw new Error("Compute is in maintenance");
    await this.ctx.blockConcurrencyWhile(async () => {
      if (await this.ctx.storage.get("stopped")) return;
      await this.ctx.storage.put("assignment", assignment);
      if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now());
    });
  }

  // A terminal run cannot reuse this run/phase object. Persist the fence before
  // destroying the Container so delayed dispatches and alarms cannot restart it.
  async stop(): Promise<{ stopped: boolean; destroyed: boolean }> {
    return this.ctx.blockConcurrencyWhile(async () => {
      await this.ctx.storage.put("stopped", true);
      await this.ctx.storage.deleteAlarm();
      const container = this.ctx.container;
      if (!container) throw new Error("Runner Container is not configured");
      const destroyed = container.running;
      if (destroyed) await container.destroy();
      return { stopped: !container.running, destroyed };
    });
  }

  async alarm(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
    if (await this.ctx.storage.get("stopped")) return;
    if (this.env.MAINTENANCE_MODE === "true") {
      // Preserve the durable assignment until maintenance ends.
      await this.ctx.storage.setAlarm(Date.now() + 60_000);
      return;
    }
    const assignment = await this.ctx.storage.get<Assignment>("assignment");
    const container = this.ctx.container;
    if (!assignment || !container) throw new Error("Runner Container assignment is unavailable");
    if (container.running) return;
    container.start({ enableInternet: true, env: {
      TP_CONTROL_URL: this.env.CONTROL_URL,
      TP_RUNNER_TOKEN: this.env.RUNNER_TOKEN,
      TP_RUN_ID: assignment.run,
      TP_RUN_PHASE: assignment.phase,
      TP_TOFU_BIN: "/usr/local/bin/tofu",
    } });
    // The one-shot runner exits after its attempt. This upper bound covers the claim lease.
    await container.setInactivityTimeout(25 * 60_000);
    console.log(JSON.stringify({ event: "terrapod.runner.started", run: assignment.run, phase: assignment.phase }));
    const attempt = { run: assignment.run, phase: assignment.phase };
    this.ctx.waitUntil(container.monitor().then(() => {
      console.log(JSON.stringify({ event: "terrapod.runner.exited", ...attempt }));
    }).catch(() => {
      console.error(JSON.stringify({ event: "terrapod.runner.exit_failed", ...attempt }));
    }));
    });
  }
}

// One durable assignment per configure run. The control-plane claim is the
// authority; redispatch may restart a container that exited before claiming.
export class ConfigureContainer extends DurableObject<ComputeEnv> {
  async schedule(run: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      if (this.ctx.container?.running) return;
      await this.ctx.storage.put("run", run);
      if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now());
    });
  }

  async alarm(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const run = await this.ctx.storage.get<string>("run");
      const container = this.ctx.container;
      if (!run || !container || !this.env.CONFIGURE_RUNNER_TOKEN) throw new Error("Configure assignment unavailable");
      if (this.env.MAINTENANCE_MODE === "true") {
        await this.ctx.storage.setAlarm(Date.now() + 60_000);
        return;
      }
      if (container.running) return;
      try {
        container.start({ enableInternet: true, env: {
          TP_CONTROL_URL: this.env.CONTROL_URL,
          TP_CONFIGURE_RUNNER_TOKEN: this.env.CONFIGURE_RUNNER_TOKEN,
          TP_CONFIGURE_RUN_ID: run,
          TP_ANSIBLE_UNPRIVILEGED: "1",
        } });
        await this.ctx.storage.delete("attempts");
        await container.setInactivityTimeout(25 * 60_000);
        this.ctx.waitUntil(container.monitor().catch(() => {
          console.error(JSON.stringify({ event: "terrapod.configure.exit_failed", run }));
        }));
      } catch (error) {
        const attempts = (await this.ctx.storage.get<number>("attempts") ?? 0) + 1;
        await this.ctx.storage.put("attempts", attempts);
        if (attempts < 4) await this.ctx.storage.setAlarm(Date.now() + attempts * 5000);
        else throw error;
      }
    });
  }
}

export default {
  async connect(socket: Socket, env: ComputeEnv): Promise<void> {
    if (env.MAINTENANCE_MODE === "true") {
      await socket.close();
      return;
    }
    const gateway = env.GATEWAY.getByName("public-gateway");
    await relay(socket, gateway.connect("gateway:" + gatewayPort, tcpOptions));
  },

  async fetch(request: Request, env: ComputeEnv): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (env.MAINTENANCE_MODE === "true" && pathname !== "/gateway/status" &&
        !/^\/run\/run-[a-f0-9-]{36}\/(?:plan|apply)\/stop$/.test(pathname)) {
      return new Response(null, { status: 503, headers: { "retry-after": "60" } });
    }
    const configure = /^\/configure\/(cfg-[a-f0-9-]{36})$/.exec(pathname);
    if (configure && request.method === "POST") {
      if (!env.CONFIGURE || !env.CONFIGURE_RUNNER_TOKEN ||
          !equalSecret(request.headers.get("authorization") ?? "", "Bearer " + env.CONFIGURE_RUNNER_TOKEN)) return new Response(null, { status: 403 });
      await env.CONFIGURE.getByName(configure[1]).schedule(configure[1]);
      return new Response(null, { status: 202 });
    }
    if (env.FIXTURE_GATEWAY && request.method === "PUT" &&
        (fixtureStateUpload.test(pathname) || fixtureConfigurationUpload.test(pathname))) {
      if (!env.TRANSFER_TOKEN || !equalSecret(request.headers.get("X-Terrapod-Internal") ?? "", env.TRANSFER_TOKEN)) {
        return new Response(null, { status: 403 });
      }
      return env.FIXTURE_GATEWAY.getByName("fixture-gateway").fetch(request);
    }
    if (/^\/api\/(?:v1|terrapod\/v1)\/state-versions\/sv-[a-f0-9-]{36}\/actions\/rollback$/.test(pathname)) {
      if (env.OPERATOR_STATE_ENABLED !== "true" || request.method !== "POST" || request.headers.get("X-Terrapod-Internal") !== env.TRANSFER_TOKEN) return new Response(null, { status: 403 });
      return env.GATEWAY.getByName("public-gateway").fetch(request);
    }
    if (pathname === "/gateway/status" && request.method === "GET") {
      const gateway = env.FIXTURE_GATEWAY?.getByName("fixture-gateway") ?? env.GATEWAY.getByName("public-gateway");
      return Response.json(await gateway.status());
    }
    const stop = /^\/run\/(run-[a-f0-9-]{36})\/(plan|apply)\/stop$/.exec(pathname);
    if (stop && request.method === "POST") {
      if (!env.TRANSFER_TOKEN || !equalSecret(request.headers.get("X-Terrapod-Internal") ?? "", env.TRANSFER_TOKEN)) return new Response(null, { status: 403 });
      const result = await env.RUNNER.getByName(stop[1] + ":" + stop[2]).stop();
      return Response.json(result, { status: result.stopped ? 200 : 503 });
    }
    const job = /^\/run\/(run-[a-f0-9-]{36})\/(plan|apply)$/.exec(pathname);
    if (!job || request.method !== "POST") return new Response(null, { status: 404 });
    const phase = job[2] === "plan" ? "plan" : "apply";
    await env.RUNNER.getByName(job[1] + ":" + phase).schedule({ run: job[1], phase });
    return new Response(null, { status: 202 });
  },
} satisfies ExportedHandler<ComputeEnv>;

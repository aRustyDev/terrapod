import { DurableObject } from "cloudflare:workers";
import { parseFixture } from "./fixture";
export { default } from "./worker";

interface Env {
  FIXTURE_CREDENTIALS: string;
  NATIVE_IMAGE: string;
  NATIVE_ORIGIN: string;
}

export class NativeRunner extends DurableObject<Env> {
  async start(launch: string) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const container = this.ctx.container;
      if (!container) throw new Error("Missing native Container binding");
      // The controller admits dispatch only for queued work, and D1 claims
      // each node atomically. A failed start may be dispatched again.
      if (container.running) return;
      const token = parseFixture(this.env.FIXTURE_CREDENTIALS).runners.find(item => item.id === "runner")?.token;
      const digest = this.env.NATIVE_IMAGE.split("@")[1];
      if (!token || !/^sha256:[a-f0-9]{64}$/.test(digest) || !this.env.NATIVE_ORIGIN.endsWith(".workers.dev")) {
        throw new Error("Native fixture configuration unavailable");
      }
      container.start({ enableInternet: true, env: {
        TERRAPOD_URL: this.env.NATIVE_ORIGIN,
        TERRAPOD_POOL_TOKEN: token,
        TERRAPOD_IMAGE_DIGEST: digest,
        TP_LAUNCH_ID: launch,
      } });
      await container.setInactivityTimeout(5 * 60_000);
      this.ctx.waitUntil(container.monitor().catch(() => {
        console.error(JSON.stringify({ event: "native-runner.exit", launch }));
      }));
    });
  }
}

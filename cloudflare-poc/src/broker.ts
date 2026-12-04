import { createDecipheriv, createCipheriv, hkdfSync, randomBytes } from "node:crypto";
import { DurableObject } from "cloudflare:workers";
import { ageIdentity } from "./age";
import { body, HttpError, string } from "./http";

export interface BrokerEnv {
  ENCRYPTION_ROOT: string;
  SOPS_CONTAINER?: DurableObjectNamespace<SopsNative>;
  SOPS_NATIVE?: Fetcher;
}

const encodedKey = /^[A-Za-z0-9_-]{43}$/;
const rootPattern = /^[a-f0-9]{64}$/;
const transferID = /^upl-[a-f0-9-]{36}$/;

function wrappingKey(root: string): Buffer {
  if (!rootPattern.test(root)) throw new Error("Encryption root must be 32 bytes encoded as lowercase hex");
  return Buffer.from(hkdfSync("sha256", Buffer.from(root, "hex"), "", "terrapod/v1/state-key-wrap", 32));
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/ready") {
        wrappingKey(env.ENCRYPTION_ROOT);
        return new Response(null, { status: 204 });
      }
      if (request.method === "GET" && url.pathname === "/sops/recipient") {
        wrappingKey(env.ENCRYPTION_ROOT);
        return Response.json({ recipient: ageIdentity(env.ENCRYPTION_ROOT).recipient });
      }
      if (request.method !== "POST") throw new HttpError(404, "Not found");
      const input = await body(request, 128 * 1024);
      if (url.pathname === "/sops/decrypt") {
        wrappingKey(env.ENCRYPTION_ROOT);
        const document = string(input.document, /^[\s\S]{1,49152}$/, "SOPS document");
        const tool = env.SOPS_NATIVE ?? env.SOPS_CONTAINER?.getByName("sops");
        if (!tool) throw new HttpError(503, "SOPS helper unavailable");
        return tool.fetch("https://sops/decrypt", {
          method: "POST",
          body: JSON.stringify({ document, identity: ageIdentity(env.ENCRYPTION_ROOT).identity }),
        });
      }
      const context = string(input.context, transferID, "transfer context");
      const master = wrappingKey(env.ENCRYPTION_ROOT);
      if (url.pathname === "/wrap") {
        const key = randomBytes(32);
        const nonce = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", master, nonce);
        cipher.setAAD(Buffer.from(context));
        const encrypted = Buffer.concat([cipher.update(key), cipher.final()]);
        return Response.json({
          key: key.toString("base64url"),
          wrapped: "v1." + Buffer.concat([nonce, encrypted, cipher.getAuthTag()]).toString("base64url"),
        });
      }
      if (url.pathname === "/unwrap") {
        const wrapped = string(input.wrapped, /^v1\.[A-Za-z0-9_-]{80}$/, "wrapped key");
        const bytes = Buffer.from(wrapped.slice(3), "base64url");
        const decipher = createDecipheriv("aes-256-gcm", master, bytes.subarray(0, 12));
        decipher.setAAD(Buffer.from(context));
        decipher.setAuthTag(bytes.subarray(44));
        const key = Buffer.concat([decipher.update(bytes.subarray(12, 44)), decipher.final()]).toString("base64url");
        if (!encodedKey.test(key)) throw new Error("Invalid key length");
        return Response.json({ key });
      }
      throw new HttpError(404, "Not found");
    } catch (error) {
      return new Response(null, { status: error instanceof HttpError ? error.status : 500 });
    }
  },
} satisfies ExportedHandler<BrokerEnv>;

export class SopsNative extends DurableObject<BrokerEnv> {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/decrypt") {
      return new Response(null, { status: 404 });
    }
    const container = this.ctx.container;
    if (!container) return new Response(null, { status: 503 });
    if (!container.running) {
      container.start({ enableInternet: false });
      await container.setInactivityTimeout(60_000);
    }
    const port = container.getTcpPort(8080);
    for (let attempt = 0; attempt < 20; attempt++) {
      try {
        const probe = await port.fetch("http://container/healthz");
        if (probe.status === 204) return port.fetch("http://container/decrypt", { method: "POST", body: request.body });
      } catch {
        // There is a gap between the container starting and the helper listening.
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    return new Response(null, { status: 503 });
  }
}

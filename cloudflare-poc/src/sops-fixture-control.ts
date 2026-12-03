import { configurationCapability, getConfigurationVersion } from "./configuration-versions";
import { verifyGrant, type ControlEnv, type StateEvent } from "./control";
import { equalSecret, HttpError, now } from "./http";
import control from "./index";
import { fixtureConfigurationUpload, fixtureStateUpload } from "./sops-fixture-paths";

export { StateEvents, WorkspaceLists } from "./index";

const limit = 1024 * 1024;

async function readFixtureUpload(request: Request): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(request.headers.get("content-length")) > limit) throw new HttpError(413, "Fixture upload too large");
  if (!request.body) throw new HttpError(422, "Missing fixture upload");
  const reader = request.body.getReader();
  const bytes = new Uint8Array(limit);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return bytes.subarray(0, length);
      if (length + value.byteLength > limit) throw new HttpError(413, "Fixture upload too large");
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export default {
  ...control,
  async fetch(request: Parameters<typeof control.fetch>[0], env: ControlEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const state = fixtureStateUpload.exec(url.pathname);
    const configuration = fixtureConfigurationUpload.exec(url.pathname);
    if (request.method !== "PUT" || (!state && !configuration)) return control.fetch(request, env, ctx);
    try {
      if (!env.COMPUTE || !env.TRANSFER_TOKEN) throw new HttpError(503, "Fixture gateway unavailable");
      const token = url.searchParams.get("token") ?? "";
      if (state) {
        verifyGrant(env, state[2] === "content" ? "upload" : "json-upload", state[1], token);
      } else if (configuration) {
        const item = await getConfigurationVersion(env, configuration[1]);
        if (item.grant_expires <= now() || !equalSecret(token, configurationCapability(env, item.id, item.grant_expires))) {
          throw new HttpError(403, "Invalid or expired configuration upload grant");
        }
      }
      return await env.COMPUTE.fetch("https://compute" + url.pathname + url.search, {
        method: "PUT",
        headers: { "X-Terrapod-Internal": env.TRANSFER_TOKEN },
        body: await readFixtureUpload(request),
      });
    } catch (error) {
      return new Response(null, { status: error instanceof HttpError ? error.status : 503 });
    }
  },
} satisfies ExportedHandler<ControlEnv, StateEvent>;

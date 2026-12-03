import { HttpError, downloadURL, objectRoute, principal, stageBody, upstreamFetch, type RegistryEnv } from "../src/core";

export default {
  async fetch(request, env) {
    try {
      const route = new URL(request.url).pathname;
      if (route === "/test/upstream") return await upstreamFetch(env, new URL("https://fixtures.example/signed"));
      const object = await objectRoute(request, env);
      if (object) return object;
      await principal(request, env, "either");
      const key = `fixture/${crypto.randomUUID()}.bin`;
      const staged = await stageBody(request.body, env.ARTIFACTS, key, {
        expectedSha256: request.headers.get("digest") ?? undefined,
      });
      return Response.json({ ...staged, url: await downloadURL(request, env, key) });
    } catch (error) {
      if (error instanceof HttpError) return new Response(error.message, { status: error.status });
      throw error;
    }
  },
} satisfies ExportedHandler<RegistryEnv>;

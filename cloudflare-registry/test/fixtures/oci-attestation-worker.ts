import { mirrorAttestor } from '../../src/oci-attestation';
import { upstreamFetch, type RegistryEnv } from '../../src/core';
export default {
  async fetch(request: Request, env: RegistryEnv) {
    try {
      const attest = mirrorAttestor(env, new URL('https://registry.example'), 'team/image', (url,init) => upstreamFetch(env,url,init));
      return Response.json(await attest(new URL(request.url).pathname.slice(1)));
    } catch { return new Response(null,{status:422}); }
  }
};

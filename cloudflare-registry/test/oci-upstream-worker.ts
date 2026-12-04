import { ociUpstream } from '../src/oci-upstream';
import type { RegistryEnv } from '../src/core';
export default {
  async fetch(_request: Request) {
    const cancelled: string[] = [];
    const discarded = (id: string, status: number, headers: Record<string,string>) => new Response(new ReadableStream({start(controller){controller.enqueue(new Uint8Array([1]));},cancel(){cancelled.push(id);}}),{status,headers});
    const fake = { CACHE_ONLY:'false', UPSTREAMS:'https://registry.example,https://cdn.example', OCI_UPSTREAM_AUTH:JSON.stringify({'https://registry.example':{username:'u',password:'p',redirectOrigins:['https://cdn.example']}}), UPSTREAM:{ async fetch(request: Request) {
      const url = new URL(request.url);
      if (url.origin === 'https://cdn.example') return new Response('ok');
      if (!request.headers.has('authorization')) return discarded('challenge',401,{'www-authenticate':'Basic realm="registry"'});
      return discarded('redirect',302,{location:'https://cdn.example/object'});
    }}} as unknown as RegistryEnv;
    const fetchUpstream = ociUpstream(fake,new URL('https://registry.example'),'team/image');
    const result = await fetchUpstream(new URL('https://registry.example/v2/team/image/blobs/sha256:abc'));
    return Response.json({status:result.status,cancelled});
  }
};

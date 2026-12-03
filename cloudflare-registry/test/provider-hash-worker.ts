import { providerH1 } from '../src/provider-hash';
import { type RegistryEnv } from '../src/core';
export default { async fetch(request:Request,env:RegistryEnv) { const key=new URL(request.url).pathname.slice(1); return Response.json({h1:await providerH1(env.ARTIFACTS,key)}); } };

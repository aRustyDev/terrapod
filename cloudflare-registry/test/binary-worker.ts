import { binaryRoutes } from '../src/binaries';
import { providerRoutes } from '../src/providers';
import { HttpError, objectRoute, type RegistryEnv } from '../src/core';
export default { async fetch(request:Request,env:RegistryEnv) { try { return await objectRoute(request,env) || await binaryRoutes(request,env) || await providerRoutes(request,env) || new Response(null,{status:404}); } catch(e) { if(e instanceof HttpError) return new Response(e.message,{status:e.status}); throw e; } } };

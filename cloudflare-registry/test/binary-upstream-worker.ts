import { acquireBinary } from '../src/binary-upstream';
import { binaryRoutes } from '../src/binaries';
import { HttpError, objectRoute, type RegistryEnv } from '../src/core';
export default { async fetch(request:Request,env:RegistryEnv) { try { const u=new URL(request.url); if(u.pathname==='/test/acquire') { const body:any=await request.json(); await acquireBinary(env,body.tool,body.version,body.os,body.arch,{[body.tool]:body.key}); return new Response('ok'); } return await objectRoute(request,env)||await binaryRoutes(request,env)||new Response(null,{status:404}); } catch(e) { if(e instanceof HttpError) return new Response(e.message,{status:e.status}); throw e; } } };

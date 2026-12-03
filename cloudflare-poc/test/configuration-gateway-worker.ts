// Local fixture exposes the private transfer route for gateway integration.
import original, { StateEvents, WorkspaceLists } from "../src/index";
import { configurationTransferRoute } from "../src/configuration-transfer";
import { HttpError } from "../src/http";
export { StateEvents, WorkspaceLists };
export default {
  ...original,
  async fetch(request: Request, env: any, ctx: ExecutionContext): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    if (pathname.startsWith("/internal/configurations/")) {
      try { return await configurationTransferRoute(request, env, pathname); }
      catch (error) { return new Response(null, { status: error instanceof HttpError ? error.status : 500 }); }
    }
    return original.fetch!(request, env, ctx) as Promise<Response>;
  },
};

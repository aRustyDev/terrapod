import vinext from "vinext/server/fetch-handler";

import { routesToControl } from "./routes.mjs";

export default {
  fetch(request: Request, env: { CONTROL: Fetcher }, ctx: ExecutionContext) {
    if (routesToControl(new URL(request.url))) {
      return env.CONTROL.fetch(new Request(request, { redirect: "manual" }));
    }
    return vinext.fetch(request, env, ctx);
  },
};

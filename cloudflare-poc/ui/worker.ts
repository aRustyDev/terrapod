import vinext from "vinext/server/fetch-handler";

import { dispatch } from "./routes.mjs";

export default {
  fetch(request: Request, env: { CONTROL: Fetcher }, ctx: ExecutionContext) {
    return dispatch(request, env.CONTROL, (req: Request) => vinext.fetch(req, env, ctx));
  },
};

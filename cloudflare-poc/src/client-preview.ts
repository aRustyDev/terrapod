import type { ControlEnv, StateEvent } from "./control";
import { json } from "./http";
import control from "./index";

export { StateEvents, WorkspaceLists } from "./index";

export function isPreviewRequest(method: string, path: string): boolean {
  if (method === "GET" && ["/healthz", "/readyz", "/.well-known/terraform.json"].includes(path)) return true;
  const api = /^\/api\/(?:tfe\/v2|v2|terrapod\/v1|v1)(\/.*)$/.exec(path)?.[1];
  if (!api) return false;
  if (method === "GET" && /^\/(?:ping|account\/details|organizations\/default(?:\/entitlement-set)?)$/.test(api)) return true;
  if (/^\/(?:organizations\/default\/)?workspaces$/.test(api)) return method === "GET" || method === "POST";
  if (/^\/workspaces\/[A-Za-z0-9_.-]+$/.test(api)) return ["GET", "PATCH", "DELETE"].includes(method);
  return method === "GET" && /^\/organizations\/default\/workspaces\/[A-Za-z0-9_.-]+$/.test(api);
}

export default {
  ...control,
  async fetch(request, env, ctx) {
    if (!isPreviewRequest(request.method, new URL(request.url).pathname)) {
      return json({ errors: [{ status: "404", title: "Route unavailable in the workspace preview" }] }, 404);
    }
    return control.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<ControlEnv, StateEvent>;

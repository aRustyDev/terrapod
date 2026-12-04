import type { ControlEnv, StateEvent } from "./control";
import { json } from "./http";
import control from "./index";

export { StateEvents, WorkspaceLists } from "./index";

export function isPreviewRequest(method: string, path: string): boolean {
  if (method === "GET" && /^\/api\/(?:v1|terrapod\/v1)\/workspaces\/[A-Za-z0-9_.-]+\/vars$/.test(path)) return true;
  if (["GET", "PUT"].includes(method) && /^\/api\/(?:v1|terrapod\/v1)\/workspaces\/[A-Za-z0-9_.-]+\/remote-state-consumers$/.test(path)) return true;
  if (method === "GET" && ["/healthz", "/readyz", "/.well-known/terraform.json"].includes(path)) return true;
  const api = /^\/api\/(?:tfe\/v2|v2|terrapod\/v1|v1)(\/.*)$/.exec(path)?.[1];
  if (!api) return false;
  if (method === "GET" && /^\/(?:ping|account\/details|organizations\/default(?:\/entitlement-set)?)$/.test(api)) return true;
  if (/^\/(?:organizations\/default\/)?workspaces$/.test(api)) return method === "GET" || method === "POST";
  if (/^\/workspaces\/[A-Za-z0-9_.-]+$/.test(api)) return ["GET", "PATCH", "DELETE"].includes(method);
  return method === "GET" && /^\/organizations\/default\/workspaces\/[A-Za-z0-9_.-]+$/.test(api);
}

type PreviewResource = {
  type: string;
  attributes: Record<string, unknown> & { permissions?: Record<string, boolean> };
};

export default {
  ...control,
  async fetch(request, env, ctx) {
    const pathname = new URL(request.url).pathname;
    if (!isPreviewRequest(request.method, pathname)) {
      return json({ errors: [{ status: "404", title: "Route unavailable in the workspace preview" }] }, 404);
    }
    const response = await control.fetch(request, env, ctx);
    if (!response.ok || !/\/(?:workspaces(?:\/[^/]+)?|entitlement-set)$/.test(pathname) || request.method === "DELETE") {
      return response;
    }
    const body = await response.json<{ data: PreviewResource | PreviewResource[] }>();
    for (const item of Array.isArray(body.data) ? body.data : [body.data]) {
      item.attributes.operations = false;
      if (item.type !== "workspaces") continue;
      item.attributes["plan-apply-enabled"] = false;
      const permissions = item.attributes.permissions;
      if (!permissions) continue;
      for (const action of ["can-queue-run", "can-queue-apply", "can-queue-destroy", "can-lock", "can-unlock", "can-force-unlock"]) {
        permissions[action] = false;
      }
    }
    return new Response(JSON.stringify(body), { status: response.status, headers: response.headers });
  },
} satisfies ExportedHandler<ControlEnv, StateEvent>;

// Public requests matching these upload operations are authenticated by the Go gateway.
export function isFixtureTransfer(request: Request): boolean {
  const path = new URL(request.url).pathname;
  if (request.method === "PUT") {
    return /^\/api\/tfe\/v2\/state-versions\/sv-[a-f0-9-]{36}\/(?:content|json-content)$/.test(path) ||
      /^\/api\/tfe\/v2\/configuration-versions\/cv-[a-f0-9-]{36}\/upload$/.test(path) ||
      /^\/api\/(?:terrapod\/)?v1\/runs\/run-[a-f0-9-]{36}\/artifacts\/(?:state|plan-log|apply-log|plan-json-output)$/.test(path);
  }
  return request.method === "POST" &&
    /^\/api\/(?:terrapod\/)?v1\/workspaces\/ws-[a-f0-9-]{36}\/state-versions\/actions\/upload$/.test(path);
}

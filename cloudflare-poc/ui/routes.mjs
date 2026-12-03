export function routesToControl(url) {
  const path = url.pathname;
  return path === "/api" || path.startsWith("/api/") ||
    path === "/oauth" || path.startsWith("/oauth/") ||
    path === "/.well-known" || path.startsWith("/.well-known/") ||
    path === "/v1" || path.startsWith("/v1/") ||
    path === "/v2" || path.startsWith("/v2/") ||
    (path === "/login" && url.searchParams.has("cli_state"));
}

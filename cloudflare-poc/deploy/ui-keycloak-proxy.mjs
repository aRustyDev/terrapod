import { createServer, request } from "node:http";

const realm = "/realms/terrapod-ui";
const oauth = realm + "/protocol/openid-connect";
const publicGets = new Set([
  realm + "/.well-known/openid-configuration",
  oauth + "/auth",
  oauth + "/certs",
  realm + "/login-actions/authenticate",
  realm + "/login-actions/restart",
]);
const publicPosts = new Set([oauth + "/token", realm + "/login-actions/authenticate"]);

createServer((incoming, outgoing) => {
  const path = (incoming.url ?? "").split("?")[0];
  const allowed = incoming.method === "GET"
    ? publicGets.has(path) || /^\/resources\/[a-zA-Z0-9_./-]+$/.test(path) && !path.includes("..")
    : incoming.method === "POST" && publicPosts.has(path);
  if (!allowed) {
    outgoing.writeHead(404).end();
    return;
  }

  const headers = {
    host: incoming.headers.host,
    "x-forwarded-host": incoming.headers.host,
    "x-forwarded-proto": "https",
    "x-forwarded-port": "443",
  };
  for (const name of ["accept", "cookie", "content-length", "content-type"]) {
    if (incoming.headers[name]) headers[name] = incoming.headers[name];
  }
  const upstream = request({
    hostname: "127.0.0.1", port: 18789, path: incoming.url, method: incoming.method, headers,
  }, response => {
    outgoing.writeHead(response.statusCode ?? 502, response.headers);
    response.pipe(outgoing);
  });
  upstream.on("error", () => outgoing.writeHead(502).end());
  outgoing.on("close", () => upstream.destroy());
  incoming.pipe(upstream);
}).listen(18790, "127.0.0.1");

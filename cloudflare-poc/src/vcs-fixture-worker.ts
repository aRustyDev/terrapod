const SHA = "1111111111111111111111111111111111111111";
const ARCHIVE =
  "H4sIAF/4EWsC/+3NQQrCMBSE4axzikcOIKFEu/IsEmwCXbSV1wQE8e6Gbgru1YX/t5lhNjPFcT6UbD7JN6cQtmze0/s+7H3b+647GvHmC+paorZL8580rUvVaxJXkmrMi06XIZboxOXxXqomJw8rMs63WuS8r/ZpDQAAAAAAAAAAAAAAAADgZ14w+LEWACgAAA==";
const comments = new Map<string, { id: number; body: string }>();
export default {
  async fetch(request: Request): Promise<Response> {
    const u = new URL(request.url);
    const path = u.pathname;
    const gh = path.startsWith("/repos/") || path.startsWith("/app/");
    if (
      path === "/app/installations/1/access_tokens" &&
      request.method === "POST"
    ) {
      if (
        !/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(
          request.headers.get("authorization") || "",
        )
      )
        return new Response("Unauthorized", { status: 401 });
      return Response.json({
        token: "fixture-installation-token",
        expires_at: "2099-01-01T00:00:00Z",
      });
    }
    if (
      gh
        ? request.headers.get("authorization") !==
          "Bearer fixture-installation-token"
        : request.headers.get("private-token") !== "fixture-token"
    )
      return new Response("Unauthorized", { status: 401 });
    const root = gh
      ? "/repos/fixture/terraform"
      : "/api/v4/projects/fixture%2Fterraform";
    if (path !== root && !path.startsWith(root + "/"))
      return new Response("Not found", { status: 404 });
    const suffix = path.slice(root.length);
    if (suffix.includes("/comments") || suffix.includes("/notes")) {
      const match = gh
        ? suffix.match(/^\/issues\/(?:comments\/(\d+)|(\d+)\/comments)$/)
        : suffix.match(/^\/merge_requests\/(\d+)\/notes(?:\/(\d+))?$/);
      if (!match) return new Response("Not found", { status: 404 });
      const id = gh ? match[1] || match[2] : match[1];
      const key = (gh ? "github:" : "gitlab:") + id;
      if (request.method === "GET")
        return Response.json(comments.has(key) ? [comments.get(key)] : []);
      if (request.method === "POST") {
        const data: any = await request.json();
        const comment = { id: Number(id), body: data.body };
        comments.set(key, comment);
        return Response.json(comment);
      }
      if (
        (gh && request.method === "PATCH") ||
        (!gh && request.method === "PUT")
      ) {
        const data: any = await request.json();
        if (!comments.has(key))
          return new Response("Not found", { status: 404 });
        const comment = { id: Number(id), body: data.body };
        comments.set(key, comment);
        return Response.json(comment);
      }
      return new Response("Method not allowed", { status: 405 });
    }
    if (request.method === "POST" && suffix.includes("/statuses/"))
      return Response.json({ ok: true });
    if (request.method !== "GET")
      return new Response("Method not allowed", { status: 405 });
    if (!suffix) return Response.json({ default_branch: "main" });
    if (suffix === "/pulls")
      return Response.json([
        {
          number: 1,
          head: {
            sha: SHA,
            ref: "feature",
            repo: { full_name: "fixture/terraform" },
          },
          base: { ref: "main", repo: { full_name: "fixture/terraform" } },
        },
      ]);
    if (suffix === "/merge_requests")
      return Response.json([
        {
          iid: 1,
          sha: SHA,
          source_branch: "feature",
          target_branch: "main",
          source_project_id: 1,
          target_project_id: 1,
        },
      ]);
    if (suffix === "/branches" || suffix === "/repository/branches")
      return Response.json([
        { name: "main", commit: { sha: SHA, id: SHA } },
        { name: "feature", commit: { sha: SHA, id: SHA } },
      ]);
    if (suffix === "/tags" || suffix === "/repository/tags")
      return Response.json([]);
    if (suffix.startsWith("/compare/"))
      return Response.json({
        files: [{ filename: "main.tf" }],
        total_files: 1,
      });
    if (suffix === "/repository/compare")
      return Response.json({
        diffs: [{ old_path: "main.tf", new_path: "main.tf" }],
      });
    if (
      suffix.startsWith("/tarball/") ||
      suffix === "/repository/archive.tar.gz"
    ) {
      const bytes = Uint8Array.from(atob(ARCHIVE), (c) => c.charCodeAt(0));
      return new Response(bytes, {
        headers: { "content-type": "application/gzip" },
      });
    }
    if (
      suffix.startsWith("/commits/") ||
      suffix.startsWith("/repository/commits/")
    )
      return Response.json({ sha: SHA, id: SHA });
    return new Response("Not found", { status: 404 });
  },
};

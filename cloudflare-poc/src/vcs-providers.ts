import { HttpError } from "./http";
import { importPKCS8, SignJWT } from "jose";
export type VcsConnection = {
  id: string;
  provider: "github" | "gitlab";
  name: string;
  server_url: string;
  status: "active" | "disabled";
  github_app_id: number;
  github_installation_id: number;
  allowed_repositories: string[];
};
export type VcsSecrets = { credential: string; webhookSecret: string };
export type VcsPullRequest = {
  number: number;
  headSha: string;
  headRef: string;
  baseRef: string;
  fork: boolean;
};
export type VcsStatus = {
  state: "pending" | "running" | "success" | "failure" | "error" | "canceled";
  description: string;
  context: string;
  targetUrl?: string;
};
export type VcsWebhookEvent = {
  repo: string;
  kind: "push" | "pull_request";
  ref: string;
  sha: string;
  number?: number;
  action?: string;
  fork?: boolean;
};
export type VcsRef = { name: string; sha: string; kind: "branch" | "tag" };
export interface VcsProvider {
  defaultBranch(repo: string): Promise<string>;
  resolveRef(repo: string, ref: string): Promise<string>;
  openPullRequests(repo: string): Promise<VcsPullRequest[]>;
  compare(repo: string, base: string, head: string): Promise<string[] | null>;
  archive(repo: string, sha: string): Promise<ArrayBuffer>;
  setStatus(repo: string, sha: string, status: VcsStatus): Promise<void>;
  comment(repo: string, number: number, body: string): Promise<void>;
  listRefs(repo: string): Promise<VcsRef[]>;
}
export function parseRepository(
  input: string,
  provider: "github" | "gitlab",
  serverUrl = "",
): string {
  let path = input;
  if (/^[a-z]+:\/\//i.test(input)) {
    let u: URL;
    try {
      u = new URL(input);
    } catch {
      throw new HttpError(422, "Invalid repository");
    }
    const origin = serverUrl
      ? new URL(serverUrl).origin
      : provider === "github"
        ? "https://github.com"
        : "https://gitlab.com";
    if (u.origin !== origin || u.username || u.password || u.search || u.hash)
      throw new HttpError(422, "Invalid repository origin");
    path = u.pathname.replace(/^\//, "");
  }
  path = path.replace(/\.git$/, "");
  const parts = path.split("/");
  if (
    parts.length < (provider === "github" ? 2 : 2) ||
    (provider === "github" && parts.length !== 2) ||
    parts.some(
      (p) => !p || p === "." || p === ".." || !/^[A-Za-z0-9_.-]+$/.test(p),
    )
  )
    throw new HttpError(422, "Invalid repository");
  return parts.join("/");
}
export function repositoryAllowed(
  connection: VcsConnection,
  repo: string,
): boolean {
  const canonical = parseRepository(
    repo,
    connection.provider,
    connection.server_url,
  ).toLowerCase();
  return (
    connection.allowed_repositories.length === 0 ||
    connection.allowed_repositories.some((raw) => {
      const pattern = raw.toLowerCase();
      if (!/^[a-z0-9_.*?/-]+$/.test(pattern) || pattern.includes(".."))
        return false;
      const regex =
        "^" +
        pattern
          .split("")
          .map((c) =>
            c === "*"
              ? ".*"
              : c === "?"
                ? "."
                : c.replace(/[.+^${}()|[\]\\]/g, "\\$&"),
          )
          .join("") +
        "$";
      return new RegExp(regex).test(
        pattern.includes("/") ? canonical : canonical.split("/")[0],
      );
    })
  );
}

const shaPattern = /^[0-9a-f]{40}$/i;
function validSha(v: unknown): string {
  if (typeof v !== "string" || !shaPattern.test(v))
    throw new HttpError(502, "Invalid provider commit SHA");
  return v;
}
export function createVcsProvider(
  connection: VcsConnection,
  secrets: VcsSecrets,
  fixture: Fetcher,
): VcsProvider {
  if (!fixture) throw new HttpError(503, "VCS fixture binding is required");
  const gh = connection.provider === "github";
  const base =
    connection.server_url ||
    (gh ? "https://api.github.com" : "https://gitlab.com");
  let token = "";
  let tokenExpires = 0;
  async function auth() {
    if (!gh) return secrets.credential;
    if (!token || Date.now() >= tokenExpires) {
      const now = Math.floor(Date.now() / 1000);
      const jwt = await new SignJWT({})
        .setProtectedHeader({ alg: "RS256", typ: "JWT" })
        .setIssuer(String(connection.github_app_id))
        .setIssuedAt(now - 30)
        .setExpirationTime(now + 540)
        .sign(await importPKCS8(secrets.credential, "RS256"));
      const r = await fixture.fetch(
        new Request(
          `${base}/app/installations/${connection.github_installation_id}/access_tokens`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${jwt}`,
              accept: "application/vnd.github+json",
            },
          },
        ),
      );
      if (!r.ok) throw new HttpError(502, "VCS fixture authentication failed");
      const obj: any = await r.json();
      if (typeof obj.token !== "string" || !obj.token)
        throw new HttpError(502, "Invalid fixture token");
      token = obj.token;
      tokenExpires = Date.parse(obj.expires_at || "") - 60000;
      if (!Number.isFinite(tokenExpires)) tokenExpires = Date.now() + 300000;
    }
    return token;
  }
  function root(repo: string) {
    const r = parseRepository(repo, connection.provider, connection.server_url);
    if (!repositoryAllowed(connection, r))
      throw new HttpError(403, "Repository is not allowed");
    return gh
      ? `/repos/${r.split("/").map(encodeURIComponent).join("/")}`
      : `/api/v4/projects/${encodeURIComponent(r)}`;
  }
  async function call(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set(
      gh ? "authorization" : "private-token",
      gh ? `Bearer ${await auth()}` : await auth(),
    );
    headers.set("accept", "application/json");
    const response = await fixture.fetch(
      new Request(base + path, { ...init, headers }),
    );
    if (!response.ok) throw new HttpError(502, "VCS fixture request failed");
    return response;
  }
  async function obj(path: string, init?: RequestInit): Promise<any> {
    return (await call(path, init)).json();
  }
  async function pages(path: string): Promise<any[]> {
    const out: any[] = [];
    for (let page = 1; page <= 20; page++) {
      const res = await call(
        `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`,
      );
      const items: any = await res.json();
      if (!Array.isArray(items))
        throw new HttpError(502, "Invalid provider list");
      out.push(...items);
      if (
        items.length < 100 &&
        !res.headers.get("x-next-page") &&
        !/rel="next"/.test(res.headers.get("link") || "")
      )
        return out;
    }
    throw new HttpError(502, "Provider list exceeds fixture limit");
  }
  return {
    async defaultBranch(repo) {
      const r = await obj(root(repo));
      if (typeof r.default_branch !== "string" || !r.default_branch)
        throw new HttpError(502, "Invalid default branch");
      return r.default_branch;
    },
    async resolveRef(repo, ref) {
      const r = await obj(
        root(repo) +
          (gh
            ? `/commits/${encodeURIComponent(ref)}`
            : `/repository/commits/${encodeURIComponent(ref)}`),
      );
      return validSha(gh ? r.sha : r.id);
    },
    async openPullRequests(repo) {
      const rows = await pages(
        root(repo) +
          (gh ? "/pulls?state=open" : "/merge_requests?state=opened"),
      );
      return rows.map((x) => {
        if (gh) {
          if (!x.head?.repo?.full_name || !x.base?.repo?.full_name)
            throw new HttpError(502, "Missing pull request source");
          return {
            number: x.number,
            headSha: validSha(x.head.sha),
            headRef: x.head.ref,
            baseRef: x.base.ref,
            fork:
              x.head.repo.full_name.toLowerCase() !==
              x.base.repo.full_name.toLowerCase(),
          };
        }
        if (x.source_project_id == null || x.target_project_id == null)
          throw new HttpError(502, "Missing merge request source");
        return {
          number: x.iid,
          headSha: validSha(x.sha),
          headRef: x.source_branch,
          baseRef: x.target_branch,
          fork: x.source_project_id !== x.target_project_id,
        };
      });
    },
    async compare(repo, baseRef, head) {
      const r = await obj(
        root(repo) +
          (gh
            ? `/compare/${encodeURIComponent(baseRef)}...${encodeURIComponent(head)}?per_page=100`
            : `/repository/compare?from=${encodeURIComponent(baseRef)}&to=${encodeURIComponent(head)}`),
      );
      if (gh) {
        if (
          !Array.isArray(r.files) ||
          r.files.length >= 100 ||
          r.total_files > r.files.length
        )
          return null;
        return r.files.map((x: any) => x.filename);
      }
      if (
        r.compare_timeout ||
        !Array.isArray(r.diffs) ||
        r.diffs.some((x: any) => x.too_large || x.collapsed)
      )
        return null;
      return r.diffs.flatMap((x: any) =>
        [x.old_path, x.new_path].filter((v: any) => typeof v === "string"),
      );
    },
    async archive(repo, sha) {
      validSha(sha);
      const resolved = await this.resolveRef(repo, sha);
      if (resolved.toLowerCase() !== sha.toLowerCase())
        throw new HttpError(502, "Archive SHA mismatch");
      const res = await call(
        root(repo) +
          (gh ? `/tarball/${sha}` : `/repository/archive.tar.gz?sha=${sha}`),
      );
      const length = Number(res.headers.get("content-length"));
      if (length > 20 * 1024 * 1024)
        throw new HttpError(502, "Archive exceeds limit");
      if (!res.body) throw new HttpError(502, "Empty archive");
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 20 * 1024 * 1024) {
            await reader.cancel();
            throw new HttpError(502, "Archive exceeds limit");
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      if (bytes[0] !== 0x1f || bytes[1] !== 0x8b)
        throw new HttpError(502, "Invalid archive");
      return bytes.buffer;
    },
    async setStatus(repo, sha, status) {
      validSha(sha);
      const state = gh
        ? ({ running: "pending", canceled: "error" } as Record<string, string>)[
            status.state
          ] || status.state
        : (
            {
              error: "failed",
              failure: "failed",
              pending: "pending",
              running: "running",
              success: "success",
              canceled: "canceled",
            } as Record<string, string>
          )[status.state];
      const data = gh
        ? {
            state,
            description: status.description,
            context: status.context,
            target_url: status.targetUrl,
          }
        : {
            state,
            description: status.description,
            name: status.context,
            target_url: status.targetUrl,
          };
      await call(root(repo) + (gh ? `/statuses/${sha}` : `/statuses/${sha}`), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(data),
      });
    },
    async comment(repo, number, body) {
      if (!Number.isSafeInteger(number) || number <= 0)
        throw new HttpError(422, "Invalid pull request");
      const marker = "<!-- terrapod-plan-summary -->";
      const base = root(repo);
      const list = gh
        ? `/issues/${number}/comments`
        : `/merge_requests/${number}/notes`;
      const comments = await pages(base + list);
      const matches = comments.filter(
        (x) => typeof x.body === "string" && x.body.startsWith(marker),
      );
      if (matches.length > 1)
        throw new HttpError(502, "Ambiguous TerraPod comment");
      const existing = matches[0];
      if (existing && (!Number.isSafeInteger(existing.id) || existing.id <= 0))
        throw new HttpError(502, "Invalid TerraPod comment ID");
      const path = existing
        ? gh
          ? `/issues/comments/${existing.id}`
          : `/merge_requests/${number}/notes/${existing.id}`
        : list;
      await call(base + path, {
        method: existing ? (gh ? "PATCH" : "PUT") : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ body: marker + "\n" + body }),
      });
    },
    async listRefs(repo) {
      const base = root(repo);
      const branches = await pages(
        base + (gh ? "/branches" : "/repository/branches"),
      );
      const tags = await pages(base + (gh ? "/tags" : "/repository/tags"));
      return [
        ...branches.map((x) => ({
          name: x.name,
          sha: validSha(x.commit?.sha || x.commit?.id),
          kind: "branch" as const,
        })),
        ...tags.map((x) => ({
          name: x.name,
          sha: validSha(x.commit?.sha || x.commit?.id),
          kind: "tag" as const,
        })),
      ];
    },
  };
}
export async function verifyWebhook(
  provider: "github" | "gitlab",
  secret: string,
  request: Request,
  rawBody: string | Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  if (!secret) return false;
  if (provider === "gitlab") {
    const actual = request.headers.get("x-gitlab-token") || "";
    const a = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(actual),
    );
    const b = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(secret),
    );
    return bytesEqual(new Uint8Array(a), new Uint8Array(b));
  }
  const sig = request.headers.get("x-hub-signature-256") || "";
  if (!/^sha256=[0-9a-f]{64}$/.test(sig)) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await crypto.subtle.sign(
      "HMAC",
      key,
      typeof rawBody === "string" ? new TextEncoder().encode(rawBody) : rawBody,
    ),
  );
  return bytesEqual(
    mac,
    Uint8Array.from(sig.slice(7).match(/../g)!, (x) => parseInt(x, 16)),
  );
}
function bytesEqual(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
export function normalizeWebhook(
  provider: "github" | "gitlab",
  event: string,
  body: any,
): VcsWebhookEvent | null {
  try {
    if (provider === "github") {
      const repo = parseRepository(body.repository.full_name, provider);
      if (event === "push") {
        return { repo, kind: "push", ref: body.ref, sha: validSha(body.after) };
      }
      if (event === "pull_request") {
        const p = body.pull_request;
        if (!p.head?.repo?.full_name || !p.base?.repo?.full_name) return null;
        return {
          repo,
          kind: "pull_request",
          ref: p.head.ref,
          sha: validSha(p.head.sha),
          number: p.number,
          action: body.action,
          fork:
            p.head.repo.full_name.toLowerCase() !==
            p.base.repo.full_name.toLowerCase(),
        };
      }
    } else {
      const repo = parseRepository(body.project.path_with_namespace, provider);
      if (event === "Push Hook")
        return { repo, kind: "push", ref: body.ref, sha: validSha(body.after) };
      if (event === "Merge Request Hook") {
        const p = body.object_attributes;
        if (p.source_project_id == null || p.target_project_id == null)
          return null;
        return {
          repo,
          kind: "pull_request",
          ref: p.source_branch,
          sha: validSha(p.last_commit?.id),
          number: p.iid,
          action: p.action,
          fork: p.source_project_id !== p.target_project_id,
        };
      }
    }
  } catch {
    return null;
  }
  return null;
}

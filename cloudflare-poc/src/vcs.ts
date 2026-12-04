import { managedRunStatus } from "./managed-run-status";
import { HttpError, record, string } from "./http";
import { createVcsProvider, normalizeWebhook, parseRepository, repositoryAllowed, verifyWebhook } from "./vcs-providers";
import { getActiveConnection } from "./vcs-connections";

export interface VcsEnv {
  DB: D1Database;
  ARTIFACTS: R2Bucket;
  VCS_FIXTURE?: Fetcher;
  VCS_FIXTURE_KEY?: string;
  PUBLIC_URL?: string;
  CONFIGURE_ENABLED?: string;
}
interface Binding {
  workspace_id: string;
  name: string;
  working_directory: string;
  connection_id: string;
  repository: string;
  repo_url: string;
  branch: string;
  prefixes_json: string;
  auto_apply: number;
  allow_forks: number;
  revision: string;
  lease: string | null;
  last_sha: string | null;
}
const shaPattern = /^[a-f0-9]{40}$/;
const refPattern = /^[a-zA-Z0-9_.@/+%=-]{1,255}$/;
export const vcsEnabled = (env: VcsEnv) => Boolean(env.VCS_FIXTURE && env.VCS_FIXTURE_KEY);

async function binding(env: VcsEnv, id: string) {
  return env.DB.prepare("SELECT b.*,w.name,w.working_directory FROM vcs_workspace_bindings b JOIN workspaces w" +
    " ON w.id=b.workspace_id WHERE b.workspace_id=? AND w.deleted_at IS NULL").bind(id).first<Binding>();
}
export async function isVcsWorkspace(env: VcsEnv, id: string) {
  return vcsEnabled(env) && Boolean(await binding(env, id));
}
async function providerFor(env: VcsEnv, id: string, repository: string) {
  const entry = await getActiveConnection(env.DB, id, env.VCS_FIXTURE_KEY!);
  if (!entry || !repositoryAllowed(entry.connection, repository)) {
    throw new HttpError(422, "Repository is outside an active VCS connection");
  }
  return createVcsProvider(entry.connection, entry.secrets, env.VCS_FIXTURE!);
}
export function changesAffect(changed: string[] | null, prefixes: string[], directory: string): boolean {
  const scope = prefixes.length ? prefixes : directory ? [directory] : [];
  return changed === null || !scope.length || changed.some(file =>
    scope.some(prefix => file === prefix || file.startsWith(prefix + "/")));
}

export function specifiesVcs(data: Record<string, unknown>) {
  const attrs = record(data.attributes ?? {});
  return "vcs-connection" in record(data.relationships ?? {}) ||
    ["vcs-repo-url","vcs-branch","trigger-prefixes","allow-fork-pr-plans","auto-apply"].some(key => key in attrs);
}

export async function prepareVcsBinding(env: VcsEnv, id: string, data: Record<string, unknown>, mode: string, directoryChanged: boolean, nonce: string) {
  if (!vcsEnabled(env)) return;
  const previous = await binding(env, id);
  const attrs = record(data.attributes ?? {});
  const relationships = record(data.relationships ?? {});
  const relation = "vcs-connection" in relationships ? record(relationships["vcs-connection"]).data : undefined;
  if (relation === null) return env.DB.prepare("DELETE FROM vcs_workspace_bindings WHERE workspace_id=? AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id=? AND w.pool_update_nonce=?)").bind(id,id,nonce);
  if (previous && mode === "local") throw new HttpError(422, "A VCS workspace requires remote execution");
  if (!specifiesVcs(data) && (!previous || !directoryChanged)) return;
  if (!previous && relation === undefined && attrs["vcs-repo-url"] === undefined) return;
  if (mode === "local") throw new HttpError(422, "A VCS workspace requires remote execution");
  let connection = previous?.connection_id;
  if (relation !== undefined) {
    const target = record(relation);
    if (target.type !== "vcs-connections") throw new HttpError(422, "Invalid VCS connection relationship");
    connection = string(target.id, /^vcs-[a-f0-9-]{36}$/, "VCS connection ID");
  }
  const raw = attrs["vcs-repo-url"] ?? previous?.repo_url;
  if (!connection || typeof raw !== "string") throw new HttpError(422, "VCS connection and repository are required");
  const selected = await getActiveConnection(env.DB, connection, env.VCS_FIXTURE_KEY!);
  if (!selected) throw new HttpError(422, "VCS connection is inactive");
  const repository = parseRepository(raw, selected.connection.provider, selected.connection.server_url);
  if (!repository || !repositoryAllowed(selected.connection, repository)) throw new HttpError(422, "Repository is outside the VCS connection");
  const branch = attrs["vcs-branch"] === "" ? "" : attrs["vcs-branch"] !== undefined ?
    string(attrs["vcs-branch"], refPattern, "VCS branch") : previous?.branch ?? "";
  const supplied = attrs["trigger-prefixes"];
  if (supplied !== undefined && (!Array.isArray(supplied) || supplied.length > 32)) throw new HttpError(422, "Invalid trigger prefixes");
  const prefixes = supplied === undefined ? previous?.prefixes_json ?? "[]" : JSON.stringify((supplied as unknown[]).map(item => {
    const path = string(item, /^[a-zA-Z0-9_./ -]{1,512}$/, "trigger prefix").replace(/\/+$/, "");
    if (path.split("/").some(segment => !segment || segment === "." || segment === "..")) throw new HttpError(422, "Invalid trigger prefix");
    return path;
  }));
  const bool = (key: string, fallback: number) => {
    const value = attrs[key];
    if (value === undefined) return fallback;
    if (typeof value !== "boolean") throw new HttpError(422, "Invalid " + key);
    return Number(value);
  };
  return env.DB.prepare("INSERT INTO vcs_workspace_bindings" +
    " (workspace_id,connection_id,repository,repo_url,branch,prefixes_json,auto_apply,allow_forks,revision)" +
    " SELECT id,?,?,?,?,?,?,?,? FROM workspaces WHERE id=? AND pool_update_nonce=? AND deleted_at IS NULL AND execution_mode='remote'" +
    " ON CONFLICT(workspace_id) DO UPDATE SET connection_id=excluded.connection_id,repository=excluded.repository," +
    " repo_url=excluded.repo_url,branch=excluded.branch,prefixes_json=excluded.prefixes_json,auto_apply=excluded.auto_apply," +
    " allow_forks=excluded.allow_forks,revision=excluded.revision,last_sha=NULL,poll_after=0,lease=NULL,lease_until=NULL" +
    " WHERE connection_id<>excluded.connection_id OR repository<>excluded.repository OR branch<>excluded.branch" +
    " OR prefixes_json<>excluded.prefixes_json OR auto_apply<>excluded.auto_apply OR allow_forks<>excluded.allow_forks OR ?=1",
  ).bind(connection, repository, raw, branch, prefixes, bool("auto-apply", previous?.auto_apply ?? 0),
    bool("allow-fork-pr-plans", previous?.allow_forks ?? 0), crypto.randomUUID(), id, nonce, Number(directoryChanged));
}
export async function vcsBindingResource(env: VcsEnv, id: string) {
  const bound = vcsEnabled(env) && await binding(env, id);
  if (!bound) return {};
  return { attributes: { "vcs-repo-url": bound.repo_url, "vcs-branch": bound.branch, "trigger-prefixes": JSON.parse(bound.prefixes_json),
    "auto-apply": Boolean(bound.auto_apply), "allow-fork-pr-plans": Boolean(bound.allow_forks), "vcs-workflow": "merge_then_apply" },
    relationship: { data: { type: "vcs-connections", id: bound.connection_id } } };
}
export async function vcsRefs(env: VcsEnv, id: string) {
  const bound = vcsEnabled(env) && await binding(env, id);
  if (!vcsEnabled(env)) throw new HttpError(404, "Not found");
  if (!bound) throw new HttpError(422, "Workspace has no VCS connection");
  const provider = await providerFor(env, bound.connection_id, bound.repository);
  const [refs, branch] = await Promise.all([
    provider.listRefs(bound.repository),
    bound.branch || provider.defaultBranch(bound.repository),
  ]);
  return Response.json({
    branches: refs.filter(ref => ref.kind === "branch").map(({name,sha}) => ({name,sha})),
    tags: refs.filter(ref => ref.kind === "tag").map(({name,sha}) => ({name,sha})),
    "default-branch": branch,
  });
}

async function stage(env: VcsEnv, provider: Awaited<ReturnType<typeof providerFor>>, bound: Binding, commit: string) {
  const bytes = await provider.archive(bound.repository, commit);
  const id = "cv-" + crypto.randomUUID();
  const key = "configurations/" + bound.workspace_id + "/" + id + "/vcs.tar.gz";
  await env.DB.prepare("INSERT INTO vcs_archives VALUES (?,?,unixepoch()+3600)").bind(id, key).run();
  const stored = await env.ARTIFACTS.put(key, bytes, { onlyIf: { etagDoesNotMatch: "*" },
    httpMetadata: { contentType: "application/gzip" }, customMetadata: { commit } });
  if (!stored) throw new HttpError(503, "VCS archive could not be staged");
  return { id, key, size: stored.size };
}

async function removeStaged(env: VcsEnv, id: string, key: string) {
  const linked = await env.DB.prepare("SELECT 1 FROM configuration_versions WHERE id=?").bind(id).first();
  if (linked) return;
  await env.ARTIFACTS.delete(key);
  await env.DB.prepare("DELETE FROM vcs_archives WHERE id=?").bind(id).run();
}

async function publish(env: VcsEnv, bound: Binding, archive: Awaited<ReturnType<typeof stage>>,
  commit: string, branch: string, speculative: boolean, automatic?: { lane: string; pull: number | null }) {
  const db = env.DB;
  const run = "run-" + crypto.randomUUID();
  const args = [bound.workspace_id, bound.revision, automatic?.lane ?? "", commit] as const;
  const condition = automatic ?
    " AND b.lease=? AND b.lease_until>unixepoch() AND w.state_diverged=0 AND w.lock_owner IS NULL" +
    " AND (w.latest_version IS NULL OR EXISTS (SELECT 1 FROM state_versions WHERE id=w.latest_version AND committed_at IS NOT NULL AND deleted_at IS NULL))" +
    " AND NOT EXISTS (SELECT 1 FROM vcs_run_decisions WHERE workspace_id=? AND binding_revision=? AND lane=? AND commit_sha=?)" : "";
  const statements = [
    db.prepare("INSERT INTO configuration_versions (id,workspace_id,actor,source,status,auto_queue_runs,speculative," +
      " grant_expires,object_key,size,created_at,uploaded_at) SELECT ?,w.id,'vcs','vcs','uploaded',0,?,0,?,?,unixepoch(),unixepoch()" +
      " FROM vcs_workspace_bindings b JOIN workspaces w ON w.id=b.workspace_id" +
      " WHERE b.workspace_id=? AND b.revision=? AND w.deleted_at IS NULL AND w.execution_mode='remote'" +
      " AND EXISTS (SELECT 1 FROM vcs_connections WHERE id=b.connection_id AND status='active')" +
      " AND EXISTS (SELECT 1 FROM vcs_archives WHERE id=? AND expires_at>unixepoch())" + condition)
      .bind(archive.id, Number(speculative), archive.key, archive.size, bound.workspace_id, bound.revision, archive.id,
        ...(automatic ? [bound.lease, ...args] : [])),
    db.prepare("INSERT INTO vcs_configurations SELECT id,?,?,? FROM configuration_versions WHERE id=?")
      .bind(bound.revision, commit, branch, archive.id),
  ];
  if (automatic) statements.push(
    db.prepare("INSERT INTO managed_runs (id,workspace_id,actor,base_version,status,created_at,updated_at," +
      " configuration_version_id,working_directory,plan_only,auto_apply,runner_policy)" +
      " SELECT ?,w.id,'vcs-poller',w.latest_version,'queued',unixepoch(),unixepoch(),cv.id,w.working_directory,?,?,'either'" +
      " FROM configuration_versions cv JOIN workspaces w ON w.id=cv.workspace_id WHERE cv.id=?")
      .bind(run, Number(speculative), speculative ? 0 : bound.auto_apply, archive.id),
    db.prepare("INSERT INTO vcs_run_decisions SELECT ?,?,?,?,id FROM managed_runs WHERE id=?").bind(...args, run),
    db.prepare("INSERT INTO vcs_run_status (run_id,connection_id,repository,commit_sha,branch,pull_number,context)" +
      " SELECT id,?,?,?,?,?,? FROM managed_runs WHERE id=?")
      .bind(bound.connection_id, bound.repository, commit, branch, automatic.pull, "terrapod/" + bound.name, run),
  );
  statements.push(db.prepare("DELETE FROM vcs_archives WHERE id=? AND EXISTS (SELECT 1 FROM configuration_versions WHERE id=?)")
    .bind(archive.id, archive.id));
  const result = await db.batch(statements);
  return Boolean(result[0].meta.changes);
}

export async function resolveVcsConfiguration(env: VcsEnv, workspace: string, override = "") {
  const bound = vcsEnabled(env) && await binding(env, workspace);
  if (!bound) return null;
  const provider = await providerFor(env, bound.connection_id, bound.repository);
  const branch = override ? string(override, refPattern, "VCS ref") : bound.branch || await provider.defaultBranch(bound.repository);
  const commit = string(await provider.resolveRef(bound.repository, branch), shaPattern, "commit SHA");
  const archive = await stage(env, provider, bound, commit);
  try {
    if (!await publish(env, bound, archive, commit, branch, Boolean(override))) {
      throw new HttpError(409, "Workspace VCS binding changed");
    }
    return { id: archive.id, commit, branch };
  } finally {
    await removeStaged(env, archive.id, archive.key);
  }
}

async function observe(env: VcsEnv, provider: Awaited<ReturnType<typeof providerFor>>, bound: Binding,
  commit: string, branch: string, pull: number | null, affected: boolean) {
  const lane = pull === null ? "branch:" + branch : "pull:" + pull;
  const args = [bound.workspace_id, bound.revision, lane, string(commit, shaPattern, "commit SHA")] as const;
  const seen = await env.DB.prepare("SELECT 1 FROM vcs_run_decisions WHERE workspace_id=? AND binding_revision=? AND lane=? AND commit_sha=?")
    .bind(...args).first();
  if (seen) return true;
  if (!affected) {
    const result = await env.DB.prepare("INSERT INTO vcs_run_decisions (workspace_id,binding_revision,lane,commit_sha)" +
      " SELECT ?,?,?,? FROM vcs_workspace_bindings WHERE workspace_id=? AND revision=? AND lease=? AND lease_until>unixepoch()" +
      " ON CONFLICT DO NOTHING").bind(...args, bound.workspace_id, bound.revision, bound.lease).run();
    return Boolean(result.meta.changes);
  }
  const workspace = await env.DB.prepare("SELECT lock_owner,state_diverged FROM workspaces WHERE id=?")
    .bind(bound.workspace_id).first<{lock_owner:string|null;state_diverged:number}>();
  if (!workspace || workspace.lock_owner || workspace.state_diverged) return false;
  const archive = await stage(env, provider, bound, commit);
  try {
    const current = pull === null ? await provider.resolveRef(bound.repository, branch) :
      (await provider.openPullRequests(bound.repository)).find(pr => pr.number === pull)?.headSha;
    if (current !== commit) return false;
    return await publish(env, bound, archive, commit, branch, pull !== null, { lane, pull });
  } finally {
    await removeStaged(env, archive.id, archive.key);
  }
}

async function pollBinding(env: VcsEnv, bound: Binding) {
  const provider = await providerFor(env, bound.connection_id, bound.repository);
  const branch = bound.branch || await provider.defaultBranch(bound.repository);
  const head = string(await provider.resolveRef(bound.repository, branch), shaPattern, "commit SHA");
  const prefixes = JSON.parse(bound.prefixes_json) as string[];
  const pulls = (await provider.openPullRequests(bound.repository)).filter(pr => pr.baseRef === branch && (!pr.fork || bound.allow_forks));
  const active = await env.DB.prepare("SELECT s.run_id,s.pull_number,s.commit_sha FROM vcs_run_status s" +
    " JOIN managed_runs r ON r.id=s.run_id WHERE r.workspace_id=? AND r.plan_only=1" +
    " AND r.status IN ('queued','planning') AND s.pull_number IS NOT NULL")
    .bind(bound.workspace_id).all<{run_id:string;pull_number:number;commit_sha:string}>();
  for (const entry of active.results) {
    if (pulls.some(pr => pr.number === entry.pull_number && pr.headSha === entry.commit_sha)) continue;
    await env.DB.prepare("UPDATE managed_runs SET status='cancelled',updated_at=unixepoch() WHERE id=? AND plan_only=1" +
      " AND status IN ('queued','planning') AND EXISTS (SELECT 1 FROM vcs_workspace_bindings" +
      " WHERE workspace_id=? AND revision=? AND lease=? AND lease_until>unixepoch())")
      .bind(entry.run_id, bound.workspace_id, bound.revision, bound.lease).run();
  }
  if (head !== bound.last_sha) {
    const changed = bound.last_sha ? await provider.compare(bound.repository, bound.last_sha, head) : null;
    if (await observe(env, provider, bound, head, branch, null, changesAffect(changed, prefixes, bound.working_directory))) {
      await env.DB.prepare("UPDATE vcs_workspace_bindings SET last_sha=? WHERE workspace_id=? AND revision=? AND lease=? AND lease_until>unixepoch()")
        .bind(head, bound.workspace_id, bound.revision, bound.lease).run();
    }
  }
  for (const pr of pulls) {
    await env.DB.prepare("INSERT INTO vcs_pull_heads (connection_id,repository,pull_number,head_sha) SELECT ?,?,?,? FROM vcs_workspace_bindings" +
      " WHERE workspace_id=? AND revision=? AND lease=? AND lease_until>unixepoch() ON CONFLICT DO UPDATE SET head_sha=excluded.head_sha")
      .bind(bound.connection_id, bound.repository, pr.number, pr.headSha, bound.workspace_id, bound.revision, bound.lease).run();
    const changed = pr.headSha === head ? [] : await provider.compare(bound.repository, head, pr.headSha);
    await observe(env, provider, bound, pr.headSha, pr.headRef, pr.number, changesAffect(changed, prefixes, bound.working_directory));
  }
}

export async function pollVcs(env: VcsEnv): Promise<void> {
  if (!vcsEnabled(env)) return;
  const due = await env.DB.prepare("SELECT b.workspace_id FROM vcs_workspace_bindings b JOIN workspaces w ON w.id=b.workspace_id" +
    " WHERE b.poll_after<=unixepoch() AND (b.lease_until IS NULL OR b.lease_until<=unixepoch()) AND w.deleted_at IS NULL" +
    " ORDER BY b.poll_after,b.workspace_id LIMIT 10").all<{workspace_id:string}>();
  for (const row of due.results) {
    const lease = crypto.randomUUID();
    const claimed = await env.DB.prepare("UPDATE vcs_workspace_bindings SET lease=?,lease_until=unixepoch()+90,poll_requested=0" +
      " WHERE workspace_id=? AND poll_after<=unixepoch() AND (lease_until IS NULL OR lease_until<=unixepoch()) RETURNING workspace_id")
      .bind(lease, row.workspace_id).first();
    if (!claimed) continue;
    try {
      const bound = await binding(env, row.workspace_id);
      if (bound?.lease === lease) await pollBinding(env, bound);
    } catch {
      console.error(JSON.stringify({event:"vcs.poll_failed", workspace: row.workspace_id}));
    } finally {
      await env.DB.prepare("UPDATE vcs_workspace_bindings SET poll_after=CASE WHEN poll_requested=1 THEN 0 ELSE unixepoch()+30 END," +
        " lease=NULL,lease_until=NULL WHERE workspace_id=? AND lease=?").bind(row.workspace_id, lease).run();
    }
  }
  const stale = await env.DB.prepare("SELECT id,object_key FROM vcs_archives WHERE expires_at<=unixepoch() LIMIT 20")
    .all<{id:string;object_key:string}>();
  for (const archive of stale.results) await removeStaged(env, archive.id, archive.object_key);
}

export async function vcsWebhook(request: Request, env: VcsEnv, provider: "github" | "gitlab"): Promise<Response> {
  if (!vcsEnabled(env) || request.method !== "POST") throw new HttpError(404, "Not found");
  const raw = await readWebhook(request);
  let document: Record<string, unknown>;
  try { document = record(JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(raw))); }
  catch { throw new HttpError(400, "Invalid webhook payload"); }
  const header = request.headers.get(provider === "github" ? "x-github-event" : "x-gitlab-event") ?? "";
  const entries = provider === "github" ?
    await env.DB.prepare("SELECT id FROM vcs_connections WHERE provider='github' AND github_installation_id=? AND status='active'")
      .bind(Number(record(document.installation ?? {}).id) || 0).all<{id:string}>() :
    await env.DB.prepare("SELECT id FROM vcs_connections WHERE provider='gitlab' AND status='active' ORDER BY id LIMIT 100").all<{id:string}>();
  const authenticated = [];
  for (const row of entries.results) {
    const entry = await getActiveConnection(env.DB, row.id, env.VCS_FIXTURE_KEY!);
    if (!entry?.secrets.webhookSecret || !await verifyWebhook(provider, entry.secrets.webhookSecret, request, raw)) continue;
    if (provider === "gitlab") {
      const project = record(document.project ?? {});
      const url = project.git_http_url ?? project.http_url ?? project.web_url;
      if (typeof url !== "string") continue;
      try { if (!parseRepository(url, provider, entry.connection.server_url)) continue; } catch { continue; }
    }
    authenticated.push(entry.connection);
  }
  if (authenticated.length !== 1) throw new HttpError(401, "Invalid or ambiguous VCS webhook");
  if (header === "ping") return Response.json({message:"pong"});
  const event = normalizeWebhook(provider, header, document);
  if (event && repositoryAllowed(authenticated[0], event.repo)) {
    await env.DB.prepare("UPDATE vcs_workspace_bindings SET poll_after=0,poll_requested=1 WHERE connection_id=? AND repository=?")
      .bind(authenticated[0].id, event.repo).run();
  }
  return Response.json({message:"accepted"});
}

async function readWebhook(request: Request): Promise<Uint8Array<ArrayBuffer>> {
  if (!request.body) throw new HttpError(400, "Missing webhook body");
  const reader = request.body.getReader();
  const bytes = new Uint8Array(256 * 1024);
  let offset = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) return bytes.slice(0, offset);
      if (item.value.length > bytes.length - offset) throw new HttpError(413, "Webhook exceeds size limit");
      bytes.set(item.value, offset);
      offset += item.value.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export async function runVcsMetadata(env: VcsEnv, run: { id: string; configuration_version_id: string | null }) {
  if (!vcsEnabled(env) || !run.configuration_version_id) return {};
  const row = await env.DB.prepare("SELECT c.commit_sha,c.branch,s.pull_number FROM vcs_configurations c" +
    " LEFT JOIN vcs_run_status s ON s.run_id=? WHERE c.configuration_id=?")
    .bind(run.id, run.configuration_version_id).first<{commit_sha:string;branch:string;pull_number:number|null}>();
  return row ? { "vcs-commit-sha":row.commit_sha, "vcs-branch":row.branch, "vcs-pull-request-number":row.pull_number } : {};
}

interface StatusRow {
  run_id: string;
  connection_id: string;
  repository: string;
  commit_sha: string;
  pull_number: number | null;
  context: string;
  generation: number;
  status: string;
  discarded: number;
  plan_only: number;
  configure_status?: string | null;
}

async function publishPullSummary(env: VcsEnv, provider: Awaited<ReturnType<typeof providerFor>>, run: StatusRow, lease: string) {
  const target = [run.connection_id,run.repository,run.pull_number];
  const key = "connection_id=? AND repository=? AND pull_number=?";
  const held = await env.DB.prepare("UPDATE vcs_pull_heads SET comment_lease=?,comment_lease_until=unixepoch()+60 WHERE " +
    key + " AND head_sha=? AND (comment_lease_until IS NULL OR comment_lease_until<=unixepoch()) RETURNING head_sha")
    .bind(lease,...target,run.commit_sha).first();
  if (!held) {
    const head = await env.DB.prepare("SELECT head_sha FROM vcs_pull_heads WHERE " + key).bind(...target).first<{head_sha:string}>();
    if (head?.head_sha === run.commit_sha) throw new Error("Pull status is already being published");
    return;
  }
  try {
    const runs = await env.DB.prepare("SELECT s.*,r.status,r.discarded,r.plan_only" + (env.CONFIGURE_ENABLED === "true" ? ",c.status AS configure_status" : "") +
      " FROM vcs_run_status s JOIN managed_runs r ON r.id=s.run_id" +
      (env.CONFIGURE_ENABLED === "true" ? " LEFT JOIN configure_runs c ON c.parent_run_id=r.id" : "") +
      " WHERE s.connection_id=? AND s.repository=? AND s.pull_number=? AND s.commit_sha=? ORDER BY s.context LIMIT 100")
      .bind(...target,run.commit_sha).all<StatusRow>();
    await provider.comment(run.repository,run.pull_number!,
      ["### TerraPod plans", ...runs.results.map(row => "- " + row.context + " · " + commitStatus(row).description)].join("\n"));
    const undecided = await env.DB.prepare("SELECT 1 FROM vcs_workspace_bindings b JOIN workspaces w ON w.id=b.workspace_id" +
      " WHERE b.connection_id=? AND b.repository=? AND w.deleted_at IS NULL AND NOT EXISTS (" +
      " SELECT 1 FROM vcs_run_decisions d WHERE d.workspace_id=b.workspace_id AND d.binding_revision=b.revision" +
      " AND d.lane=? AND d.commit_sha=?) LIMIT 1")
      .bind(run.connection_id,run.repository,"pull:"+run.pull_number,run.commit_sha).first();
    const failed = runs.results.some(row => commitStatus(row).state === "failure");
    const complete = !undecided && runs.results.every(row => commitStatus(row).state === "success");
    await provider.setStatus(run.repository,run.commit_sha,{context:"terrapod/plan",
      state:failed ? "failure" : complete ? "success" : "pending",
      description:failed ? "A plan failed" : complete ? "Affected plans finished" : "Waiting for plans"});
    await provider.setStatus(run.repository,run.commit_sha,{context:"terrapod/policy",state:"pending",
      description:"Fixture policy evaluation unavailable"});
  } finally {
    await env.DB.prepare("UPDATE vcs_pull_heads SET comment_lease=NULL,comment_lease_until=NULL WHERE " +
      key + " AND comment_lease=?").bind(...target,lease).run();
  }
}
function commitStatus(row: StatusRow) {
  switch (managedRunStatus(row)) {
    case "queued": return {state:"pending",description:"Waiting for runner"} as const;
    case "planning": return {state:"running",description:"Plan in progress"} as const;
    case "planned": return {state:"running",description:"Awaiting confirmation"} as const;
    case "apply_queued": return {state:"pending",description:"Waiting to apply"} as const;
    case "configuring": return {state:"running",description:"Configure in progress"} as const;
    case "applying": return {state:"running",description:"Apply in progress"} as const;
    case "applied": return {state:"success",description:row.plan_only ? "Plan finished" : "Run complete"} as const;
    case "cancelled": return row.discarded ? {state:"failure",description:"Plan discarded"} as const :
      {state:"canceled",description:"Run canceled"} as const;
    default: return {state:"failure",description:"Run failed"} as const;
  }
}

export async function publishVcsStatuses(env: VcsEnv): Promise<void> {
  if (!vcsEnabled(env)) return;
  const rows = await env.DB.prepare("SELECT s.run_id FROM vcs_run_status s WHERE s.delivered<s.generation" +
    " AND s.next_attempt<=unixepoch() AND (s.lease_until IS NULL OR s.lease_until<=unixepoch())" +
    " ORDER BY s.next_attempt,s.run_id LIMIT 15").all<{run_id:string}>();
  for (const row of rows.results) {
    const lease = crypto.randomUUID();
    const held = await env.DB.prepare("UPDATE vcs_run_status SET lease=?,lease_until=unixepoch()+60" +
      " WHERE run_id=? AND delivered<generation AND next_attempt<=unixepoch() AND (lease_until IS NULL OR lease_until<=unixepoch()) RETURNING run_id")
      .bind(lease, row.run_id).first();
    if (!held) continue;
    let generation: number | null = null;
    try {
      const current = await env.DB.prepare("SELECT s.*,r.status,r.discarded,r.plan_only" + (env.CONFIGURE_ENABLED === "true" ? ",c.status AS configure_status" : "") +
        " FROM vcs_run_status s JOIN managed_runs r ON r.id=s.run_id" +
        (env.CONFIGURE_ENABLED === "true" ? " LEFT JOIN configure_runs c ON c.parent_run_id=r.id" : "") +
        " WHERE s.run_id=? AND s.lease=?").bind(row.run_id,lease).first<StatusRow>();
      if (!current) continue;
      const provider = await providerFor(env,current.connection_id,current.repository);
      await provider.setStatus(current.repository,current.commit_sha,{...commitStatus(current),context:current.context,
        targetUrl:env.PUBLIC_URL && new URL("/api/tfe/v2/runs/"+current.run_id,env.PUBLIC_URL).href});
      if (current.pull_number !== null) await publishPullSummary(env,provider,current,lease);
      generation = current.generation;
    } catch {
      console.error(JSON.stringify({event:"vcs.status_failed",run:row.run_id}));
    } finally {
      await env.DB.prepare("UPDATE vcs_run_status SET delivered=COALESCE(?,delivered),next_attempt=CASE WHEN ? IS NULL THEN unixepoch()+30 ELSE 0 END," +
        " lease=NULL,lease_until=NULL WHERE run_id=? AND lease=?").bind(generation,generation,row.run_id,lease).run();
    }
  }
}

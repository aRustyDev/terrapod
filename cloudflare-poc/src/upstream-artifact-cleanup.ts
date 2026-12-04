import type { ControlEnv } from "./control";

type ArtifactEnv = Pick<ControlEnv, "DB" | "ARTIFACTS">;

// Deletion is claimed in D1 before touching R2. An accepted receipt and its
// journal removal commit together, so a claimed key cannot become accepted.
// Deletion claims remain as tombstones and are revisited: an interrupted
// in-flight upload might still finish after the first deletion attempt.
export async function reapUpstreamArtifactUploads(env: ArtifactEnv): Promise<void> {
  const candidates = await env.DB.prepare("SELECT object_key FROM upstream_artifact_uploads" +
    " WHERE expires_at <= unixepoch() ORDER BY checked_at, expires_at, object_key LIMIT 50")
    .all<{object_key:string}>();
  for (const candidate of candidates.results) {
    const claimed = await env.DB.prepare("UPDATE upstream_artifact_uploads SET status='deleting', checked_at=unixepoch()" +
      " WHERE object_key=? AND expires_at<=unixepoch() AND NOT EXISTS (SELECT 1 FROM run_attempts a" +
      " WHERE a.log_key=upstream_artifact_uploads.object_key OR a.upstream_json_key=upstream_artifact_uploads.object_key)" +
      " RETURNING object_key").bind(candidate.object_key).first();
    if (claimed) await env.ARTIFACTS.delete(candidate.object_key);
  }
}

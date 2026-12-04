import { createHash } from "node:crypto";
import { HttpError, now } from "./http";
import type { ControlEnv } from "./control";
import type { Run } from "./runs";

const maximumLog = 4 * 1024 * 1024;

export async function uploadRunLog(request: Request, env: Pick<ControlEnv, "DB" | "ARTIFACTS">, run: Run): Promise<Response> {
  if (request.method !== "PUT") throw new HttpError(404, "Not found");
  const length = Number(request.headers.get("content-length"));
  if (!request.body || !Number.isSafeInteger(length) || length < 1 || length > maximumLog) {
    throw new HttpError(413, "Invalid log size");
  }
  if (!run.lease_nonce || !run.lease_hash || !["planning", "applying"].includes(run.status)) {
    throw new HttpError(409, "An active attempt is required");
  }
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength !== length) throw new HttpError(422, "Log length differs from its declaration");
  const digest = createHash("sha256").update(new Uint8Array(bytes)).digest("hex");
  const phase = run.status === "planning" ? "plan" : "apply";
  const key = run.id + "/logs/" + phase + "/" + run.lease_nonce + "/" + digest;
  await env.ARTIFACTS.put(key, bytes, { onlyIf: { etagDoesNotMatch: "*" } });
  const result = await env.DB.prepare("UPDATE run_attempts SET log_key = ?, log_sha256 = ?" +
    " WHERE run_id = ? AND phase = ? AND nonce = ? AND (log_key IS NULL OR log_sha256 = ?)" +
    " AND EXISTS (SELECT 1 FROM managed_runs r WHERE r.id = run_attempts.run_id AND r.lease_nonce = run_attempts.nonce" +
    " AND r.lease_hash = ? AND r.lease_expires > ? AND r.status = ?) RETURNING log_key")
    .bind(key, digest, run.id, phase, run.lease_nonce, digest, run.lease_hash, now(), run.status).first();
  if (!result) throw new HttpError(409, "Attempt log or lease changed");
  return new Response(null, { status: 204 });
}

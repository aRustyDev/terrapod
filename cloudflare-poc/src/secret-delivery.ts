import { hash, HttpError } from "./http";

interface Selection {
  workspace_id: string; run_id: string; phase: string; attempt_nonce: string;
  fence: number; secret_version: string | null; delivery: string | null; ciphertext_sha256: string | null;
}
type Selector = { sql: string; bindings: (string | number | null)[] };

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function validate(value: unknown, delivery: string): void {
  if (!object(value)) throw new HttpError(503, "Invalid secret payload");
  if (delivery === "legacy-apply") return;
  if (delivery === "plan-env" || delivery === "apply-env") {
    if (Object.entries(value).some(([key, val]) => key !== "CLOUDFLARE_API_TOKEN" || typeof val !== "string"))
      throw new HttpError(503, "Invalid secret payload");
    return;
  }
  if (delivery !== "configure-credentials" || Object.keys(value).some(k => !["ansible_machine_auth", "ansible_vault_auth"].includes(k)))
    throw new HttpError(503, "Invalid secret payload");
  for (const [kind, entries] of Object.entries(value)) {
    if (!object(entries)) throw new HttpError(503, "Invalid secret payload");
    for (const [name, fields] of Object.entries(entries)) {
      if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(name) || !object(fields) ||
          Object.entries(fields).some(([key, val]) => typeof val !== "string" ||
            !(kind === "ansible_machine_auth" ? ["private_key", "password", "become_password"] : ["password"]).includes(key)) ||
          (kind === "ansible_vault_auth" ? !fields.password : !fields.private_key && !fields.password))
        throw new HttpError(503, "Invalid secret payload");
    }
  }
}

/** The selector is trusted SQL and must itself enforce current authorization. */
export async function resolveSecretDelivery(env: Pick<import("./control").ControlEnv, "DB" | "SECRET_DOCS" | "BROKER">, selector: Selector): Promise<Response> {
  const select = () => env.DB.prepare(selector.sql).bind(...selector.bindings).first<Selection>();
  const selected = await select();
  if (!selected) throw new HttpError(403, "Secret delivery is not authorized");
  if (!selected.secret_version) return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  if (!selected.delivery || !selected.attempt_nonce) throw new HttpError(403, "Secret delivery is not authorized");
  const doc = await env.SECRET_DOCS.get(selected.workspace_id + "/" + selected.secret_version + ".json");
  if (!doc || doc.size > 48 * 1024) throw new HttpError(503, "Bound secret version unavailable");
  const document = await doc.text();
  if (selected.ciphertext_sha256 !== null && hash(document).toString("hex") !== selected.ciphertext_sha256)
    throw new HttpError(503, "Bound secret version unavailable");
  const current = await select();
  if (!current || current.workspace_id !== selected.workspace_id || current.run_id !== selected.run_id ||
      current.phase !== selected.phase || current.attempt_nonce !== selected.attempt_nonce ||
      current.fence !== selected.fence || current.secret_version !== selected.secret_version ||
      current.delivery !== selected.delivery || current.ciphertext_sha256 !== selected.ciphertext_sha256)
    throw new HttpError(409, "Lease moved before secret delivery");
  let response: Response;
  try {
    response = await env.BROKER.fetch("https://broker/sops/decrypt", { method: "POST", body: JSON.stringify({ document }), signal: AbortSignal.timeout(10_000) });
  } catch { throw new HttpError(503, "Bound secret resolution failed"); }
  if (!response.ok || !response.body) throw new HttpError(503, "Bound secret resolution failed");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let content = "", size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 64 * 1024) throw new Error("too large");
      content += decoder.decode(value, { stream: true });
    }
    content += decoder.decode();
  } catch { throw new HttpError(503, "Bound secret resolution failed"); }
  finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  let payload: unknown;
  try { payload = JSON.parse(content); } catch { throw new HttpError(503, "Invalid secret payload"); }
  validate(payload, selected.delivery);
  const access = await env.DB.prepare(
    `INSERT INTO secret_delivery_audit (workspace_id,run_id,phase,attempt_nonce,fence,secret_version,delivery,ciphertext_sha256,accessed_at)
     SELECT workspace_id,run_id,phase,attempt_nonce,fence,secret_version,delivery,ciphertext_sha256,unixepoch()
     FROM (${selector.sql}) AS authorized WHERE workspace_id = ? AND run_id = ? AND phase = ? AND attempt_nonce = ?
       AND fence = ? AND secret_version = ? AND delivery = ? AND ciphertext_sha256 IS ? RETURNING run_id`
  ).bind(...selector.bindings, selected.workspace_id, selected.run_id, selected.phase, selected.attempt_nonce,
    selected.fence, selected.secret_version, selected.delivery, selected.ciphertext_sha256).first();
  if (!access) throw new HttpError(409, "Lease moved before secret delivery");
  return Response.json(payload, { headers: { "cache-control": "no-store", "x-terrapod-secret-delivery": selected.delivery } });
}

import { createHash } from "node:crypto";
import { plaintext } from "./envelope";
import { HttpError } from "./http";
import type { ControlEnv } from "./control";

interface ConfigureArchive {
  archive_key: string;
  archive_configuration_id?: string | null;
  archive_transfer_id?: string | null;
  archive_plain_size?: number | null;
}

/** Authorize the configure lease before opening the pinned archive. */
export async function readConfigureArchive(env: Pick<ControlEnv, "DB" | "ARTIFACTS"> & { BROKER?: Fetcher }, run: ConfigureArchive): Promise<Response> {
  const headers = { "content-type": "application/octet-stream", "cache-control": "private, no-store" };
  if (!run.archive_transfer_id) {
    const object = await env.ARTIFACTS.get(run.archive_key);
    if (!object) throw new HttpError(503, "Configuration archive is unavailable");
    return new Response(object.body, { headers });
  }
  const transfer = await env.DB.prepare(
    "SELECT wrapped_key FROM configuration_transfers WHERE id=? AND configuration_id=?",
  ).bind(run.archive_transfer_id, run.archive_configuration_id ?? null).first<{ wrapped_key: string }>();
  if (!transfer || !run.archive_plain_size) throw new HttpError(503, "Configuration archive encryption metadata is unavailable");
  if (!env.BROKER) throw new HttpError(503, "Configuration key broker is unavailable");
  const unwrapped = await env.BROKER.fetch("https://broker/unwrap", {
    method: "POST", body: JSON.stringify({ context: run.archive_transfer_id, wrapped: transfer.wrapped_key }),
  });
  if (!unwrapped.ok) throw new HttpError(503, "Configuration key broker is unavailable");
  const { key } = await unwrapped.json<{ key: string }>();
  if (typeof key !== "string" || Buffer.from(key, "base64url").length !== 32) {
    throw new HttpError(503, "Configuration key broker returned an invalid key");
  }
  const object = await env.ARTIFACTS.get(run.archive_key);
  if (!object) throw new HttpError(503, "Configuration archive is unavailable");
  return new Response(plaintext(object.body, key, run.archive_plain_size), {
    headers: { ...headers, "content-length": String(run.archive_plain_size) },
  });
}

export async function configurationArchiveDigest(env: Pick<ControlEnv, "ARTIFACTS">, key: string, transferID: string | null): Promise<string> {
  if (transferID) {
    const archive = await env.ARTIFACTS.head(key);
    const digest = archive?.customMetadata?.sha256;
    if (digest && /^[a-f0-9]{64}$/.test(digest)) return digest;
    throw new HttpError(503, "Configuration archive digest is unavailable");
  }
  const archive = await env.ARTIFACTS.get(key);
  if (!archive) throw new HttpError(503, "Configuration archive is unavailable");
  const hash = createHash("sha256");
  for await (const chunk of archive.body) hash.update(chunk);
  return hash.digest("hex");
}

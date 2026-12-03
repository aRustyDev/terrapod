import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const accountPattern = /^[a-f0-9]{32}$/;
const databasePattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

function signedR2URL(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password ||
      !url.hostname.endsWith(".r2.cloudflarestorage.com")) {
    throw new Error("D1 supplied an unsupported signed object URL");
  }
  return url;
}

// The token is sent only to Cloudflare's API, never to the signed object URL.
export function d1RestCopy({ account, token, fetcher = fetch, pause = sleep, maxBytes = 256 * 1024 * 1024 }) {
  if (!accountPattern.test(account) || typeof token !== "string" || !token || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error("Invalid D1 copy configuration");
  }
  async function api(database, operation, body) {
    if (!databasePattern.test(database)) throw new Error("Invalid D1 database ID");
    const response = await fetcher(`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${database}/${operation}`, {
      method: "POST", redirect: "manual", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error(`D1 ${operation} returned HTTP ${response.status}`);
    const data = await response.json();
    if (!data.success || !data.result || data.result.success === false || data.result.status === "error") throw new Error(`D1 ${operation} failed`);
    return data.result;
  }
  async function poll(database, operation, result, nextBody) {
    for (let attempt = 0; attempt < 300; attempt++) {
      if (result.status === "complete") return result;
      if (!result.at_bookmark) throw new Error(`D1 ${operation} omitted its bookmark`);
      await pause(1000);
      result = await api(database, operation, nextBody(result.at_bookmark));
    }
    throw new Error(`D1 ${operation} timed out`);
  }
  async function exportSQL(database) {
    const initial = await api(database, "export", { output_format: "polling", dump_options: { compatibility: "d1" } });
    const result = await poll(database, "export", initial, bookmark => ({ output_format: "polling", current_bookmark: bookmark }));
    const response = await fetcher(signedR2URL(result.result?.signed_url), { redirect: "manual", signal: AbortSignal.timeout(30000) });
    if (!response.ok || !response.body) throw new Error("D1 export download failed");
    const chunks = []; let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxBytes) throw new Error("D1 export exceeds the configured copy limit");
      chunks.push(Buffer.from(chunk));
    }
    return { sql: Buffer.concat(chunks, size), bookmark: result.at_bookmark };
  }
  async function importSQL(database, sql) {
    if (!Buffer.isBuffer(sql) || sql.length < 1 || sql.length > maxBytes) throw new Error("Invalid D1 import size");
    const etag = createHash("md5").update(sql).digest("hex");
    const initialized = await api(database, "import", { action: "init", etag });
    if (typeof initialized.filename !== "string" || !initialized.filename) throw new Error("D1 import omitted its filename");
    const uploaded = await fetcher(signedR2URL(initialized.upload_url), {
      method: "PUT", redirect: "manual", body: sql, signal: AbortSignal.timeout(30000),
    });
    if (!uploaded.ok || uploaded.headers.get("etag")?.replaceAll('"', "") !== etag) throw new Error("D1 import upload failed integrity verification");
    const started = await api(database, "import", { action: "ingest", etag, filename: initialized.filename });
    const result = await poll(database, "import", started, bookmark => ({ action: "poll", current_bookmark: bookmark }));
    return { bookmark: result.result?.final_bookmark ?? result.at_bookmark };
  }
  return { exportSQL, importSQL };
}

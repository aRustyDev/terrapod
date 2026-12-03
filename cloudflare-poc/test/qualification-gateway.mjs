import assert from "node:assert/strict";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

// Only classify a fixed Go 404 body; never print or retain arbitrary content.
async function readLimited(response, max) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const parts = [];
  let size = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) return Buffer.concat(parts);
      size += value.byteLength;
      if (size > max) throw new Error("Response exceeds the qualification limit");
      parts.push(Buffer.from(value));
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

function contentClass(response) {
  const value = response.headers.get("content-type") ?? "";
  if (/^text\/plain(?:\s*;|$)/i.test(value)) return "text/plain";
  if (/^application\/(?:vnd\.api\+)?json(?:\s*;|$)/i.test(value)) return "json";
  return value ? "other" : "absent";
}

// A separate isolated-only HMAC key validates the pool and origin without
// ever sending admin or listener credentials to an unverified hostname.
export async function confirmQualificationGateway(transferURL, pool, challengeKey, fetcher = fetch, wait = delay) {
  const target = new URL(transferURL);
  assert.equal(target.protocol, "https:");
  assert.equal(target.hostname, "upload-poc.example.test");
  assert.ok(!target.username && !target.password && !target.port && !target.search && !target.hash && target.pathname === "/");
  assert.match(pool.id, /^apool-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
  assert.match(pool.attributes?.name ?? "", /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
  if (!/^[a-f0-9]{64}$/.test(challengeKey ?? "")) throw new Error("Missing isolated qualification challenge key");
  const observations = { statuses: {}, go404: 0, last: null };
  // Spectrum Worker-origin changes can take longer than two minutes to reach
  // the data plane. Keep the credential-free identity check bounded, while
  // allowing the guarded switch enough time to converge.
  const maxAttempts = 180;
  for (let attempt=0;attempt<maxAttempts;attempt++) {
    const nonce = randomBytes(16).toString("hex");
    let result;
    try {
      result = await fetcher(new URL("/.well-known/terrapod-qualification/" + nonce + "/" + pool.id,target), {
        headers: {connection:"close"}, redirect:"error", signal: AbortSignal.timeout(5000),
      });
    } catch (error) {
      const retryable=error instanceof TypeError || (error instanceof Error && ["TimeoutError","AbortError"].includes(error.name));
      if (!retryable || attempt===maxAttempts-1) throw new Error("Spectrum gateway did not become reachable; observations=" + JSON.stringify(observations));
      await wait(Math.min(500*2**attempt,2000));
      continue;
    }
    const type = contentClass(result);
    let go404 = false;
    if (result.status === 404 && type === "text/plain") {
      try { go404 = (await readLimited(result, 19)).equals(Buffer.from("404 page not found\n")); } catch {}
    }
    observations.statuses[result.status] = (observations.statuses[result.status] ?? 0) + 1;
    if (go404) observations.go404++;
    observations.last = { at: new Date().toISOString(), status: result.status, contentType: type, go404 };
    if ([404,429,502,503,504].includes(result.status) && attempt<maxAttempts-1) {
      if (result.body && !result.body.locked) await result.body.cancel().catch(() => {});
      await wait(Math.min(500*2**attempt,2000));
      continue;
    }
    if (result.status !== 200) {
      if (result.body && !result.body.locked) await result.body.cancel().catch(() => {});
      throw new Error("Spectrum gateway identity was not verified; observations=" + JSON.stringify(observations));
    }
    let payload;
    try { payload = JSON.parse((await readLimited(result, 8192)).toString("utf8")); }
    catch { throw new Error("Invalid Spectrum qualification response"); }
    if (payload.id !== pool.id) throw new Error("Spectrum hostname reached a different pool");
    if (payload.name !== pool.attributes.name) throw new Error("Pool identity differs across origins");
    if (!/^[a-f0-9]{64}$/.test(payload.proof ?? "")) throw new Error("Missing qualification proof");
    const signed = `terrapod-qualification:v1\n${nonce}\n${pool.id}\n${pool.attributes.name}`;
    const expected = createHmac("sha256",Buffer.from(challengeKey,"hex")).update(signed).digest();
    assert.ok(timingSafeEqual(Buffer.from(payload.proof,"hex"),expected),"Spectrum qualification proof differs");
    return;
  }
}

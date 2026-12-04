// Disposable component probe: every request uses the fixture's isolated bindings.
export async function drill(env) {
  const schema = "CREATE TABLE IF NOT EXISTS witness (id TEXT PRIMARY KEY, generation INTEGER NOT NULL, writable INTEGER NOT NULL, digest TEXT NOT NULL)";
  await env.SOURCE.prepare(schema).run(); await env.TARGET.prepare(schema).run();
  const nonce = crypto.randomUUID();
  const payload = new TextEncoder().encode(`recovery-component:${nonce}`);
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", payload)), b => b.toString(16).padStart(2, "0")).join("");
  const key = `source/${nonce}`, copy = `recovery/${nonce}`;
  await env.SOURCE.prepare("INSERT INTO witness VALUES (?,1,1,?)").bind(nonce,digest).run();
  await env.OBJECTS.put(key,payload);
  const source = await env.OBJECTS.get(key);
  if (!source) throw new Error("source object missing");
  await env.OBJECTS.put(copy,source.body);
  const restored = await env.OBJECTS.get(copy);
  if (!restored) throw new Error("recovery object missing");
  const restoredDigest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await restored.arrayBuffer())), b => b.toString(16).padStart(2, "0")).join("");
  if (restoredDigest !== digest) throw new Error("digest mismatch");
  const fenced = await env.SOURCE.prepare("UPDATE witness SET writable=0 WHERE id=? AND generation=1 AND writable=1").bind(nonce).run();
  const rejected = await env.SOURCE.prepare("UPDATE witness SET digest='stale' WHERE id=? AND generation=1 AND writable=1").bind(nonce).run();
  if (fenced.meta.changes !== 1 || rejected.meta.changes !== 0) throw new Error("fence failed");
  const row = await env.SOURCE.prepare("SELECT generation,writable,digest FROM witness WHERE id=?").bind(nonce).first();
  await env.TARGET.prepare("INSERT INTO witness VALUES (?,2,1,?)").bind(nonce,row.digest).run();
  const target = await env.TARGET.prepare("SELECT generation,writable,digest FROM witness WHERE id=?").bind(nonce).first();
  if (row.writable !== 0 || target.generation !== 2 || target.writable !== 1 || target.digest !== restoredDigest) throw new Error("target witness mismatch");
  await env.OBJECTS.delete([key,copy]);
  return { sourceGeneration: row.generation, sourceWritable: row.writable, targetGeneration: target.generation, targetWritable: target.writable, digestMatched: true, staleWriteChanges: rejected.meta.changes };
}
export default { async fetch(request, env) {
  if (request.method !== "POST" || new URL(request.url).pathname !== "/drill") return new Response(null,{status:404});
  if (typeof env.TOKEN !== "string" || !/^[a-f0-9]{64}$/.test(env.TOKEN)) return new Response(null, { status: 503 });
  const supplied = request.headers.get("authorization") ?? "";
  const encoder = new TextEncoder();
  const actual = encoder.encode(supplied), expected = encoder.encode(`Bearer ${env.TOKEN}`);
  if (actual.length !== expected.length || !crypto.subtle.timingSafeEqual(actual,expected)) return new Response(null,{status:403});
  try { return Response.json(await drill(env)); } catch { return new Response(null,{status:500}); }
} };

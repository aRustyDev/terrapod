// Disposable fixture only: authenticated bridge to dedicated recovery bindings.
const maxBody = 8 * 1024 * 1024;
const keyPattern = /^(?:configurations\/)?ws-[a-f0-9-]{36}\/(?:sv|cv)-[a-f0-9-]{36}\/upl-[a-f0-9-]{36}\.tps$/;
const tables = /^(?:workspaces|state_versions|transfers|configuration_versions|configuration_transfers)$/;
function statement(db, entry) {
  if (!entry || typeof entry.sql !== 'string' || !Array.isArray(entry.args) || entry.sql.length > 4096 || entry.args.length > 32) throw Error('invalid statement');
  // The bridge is only bound to a fresh D1 database. Restrict its surface to
  // the importer tables and parameterized single-statement reads/inserts.
  const match = /^(?:SELECT\s+.+?\s+FROM|INSERT\s+INTO)\s+([a-z_]+)\b/i.exec(entry.sql);
  if (!match || !tables.test(match[1]) || /;|--|\/\*/.test(entry.sql)) throw Error('invalid SQL');
  if (!entry.args.every(v => v === null || ['string','number'].includes(typeof v))) throw Error('invalid parameter');
  return db.prepare(entry.sql).bind(...entry.args);
}
export default { async fetch(request, env) {
  if (request.method !== 'POST' || new URL(request.url).pathname !== '/ops') return new Response(null,{status:404});
  if (typeof env.TOKEN !== "string" || !/^[a-f0-9]{64}$/.test(env.TOKEN)) return new Response(null, { status: 503 });
  const enc = new TextEncoder(), actual = enc.encode(request.headers.get('authorization') ?? ''), expected = enc.encode(`Bearer ${env.TOKEN}`);
  if (actual.length !== expected.length || !crypto.subtle.timingSafeEqual(actual,expected)) return new Response(null,{status:403});
  if (env.SOURCE_READ_GATE === 'true') {
    try { const gate = await env.DB.prepare("SELECT writable FROM recovery_gate WHERE id=1 AND node='source-01'").first(); if (gate?.writable !== 1) return new Response(null,{status:503}); }
    catch { return new Response(null,{status:503}); }
  } else if (env.SOURCE_READ_GATE !== undefined && env.SOURCE_READ_GATE !== 'false') return new Response(null,{status:503});
  if (Number(request.headers.get('content-length') || 0) > maxBody) return new Response(null,{status:413});
  try {
    const raw = await request.text(); if (raw.length > maxBody) return new Response(null,{status:413});
    const input = JSON.parse(raw);
    if (input.op === 'query') {
      const query = statement(env.DB,input.statement);
      if (input.method === 'first') return Response.json({value:await query.first()});
      if (input.method === 'all') return Response.json({value:await query.all()});
      if (input.method === 'run') return Response.json({value:await query.run()});
    }
    if (input.op === 'batch' && Array.isArray(input.statements) && input.statements.length <= 100) return Response.json({value:await env.DB.batch(input.statements.map(s => statement(env.DB,s)))});
    if (input.op === 'object' && ['state','artifacts'].includes(input.bucket) && keyPattern.test(input.key)) {
      const bucket = input.bucket === 'state' ? env.STATE : env.ARTIFACTS;
      if (input.method === 'put' && typeof input.value === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(input.value)) {
        const bytes = Uint8Array.from(atob(input.value), c => c.charCodeAt(0)); await bucket.put(input.key,bytes); return Response.json({value:true});
      }
      if (input.method === 'get') { const object = await bucket.get(input.key); if (!object) return Response.json({value:null}); const bytes = new Uint8Array(await object.arrayBuffer()); let str=''; for (const byte of bytes) str+=String.fromCharCode(byte); return Response.json({value:btoa(str)}); }
    }
    if (input.op === 'broker' && ['wrap','unwrap'].includes(input.action)) {
      const result = await env.BROKER.fetch(`https://broker/${input.action}`,{method:'POST',body:JSON.stringify(input.body)});
      if (!result.ok) throw Error('broker failure'); return Response.json({value:await result.json()});
    }
    return new Response(null,{status:400});
  } catch { return new Response(null,{status:400}); }
} };

// Adapter for the offline importer. The token never appears in a URL or log.
export function hostedBindings({origin, token, fetchImpl = fetch}) {
  const url = new URL('/ops', origin);
  if (url.protocol !== 'https:' || url.username || url.password || !token) throw Error('A protected HTTPS fixture origin and token are required');
  async function call(input) {
    const response = await fetchImpl(url, {method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify(input),redirect:'error'});
    if (!response.ok) throw Error(`Fixture operation failed (${response.status})`);
    return (await response.json()).value;
  }
  const db = {prepare(sql) { return {bind(...args) { const statement = {sql,args}; return {statement, first:() => call({op:'query',method:'first',statement}), all:() => call({op:'query',method:'all',statement}), run:() => call({op:'query',method:'run',statement})}; }}; }, batch(statements) { return call({op:'batch',statements:statements.map(s => s.statement)}); }};
  function bucket(name) { return {put(key,bytes) {return call({op:'object',bucket:name,method:'put',key,value:Buffer.from(bytes).toString('base64')});}, async get(key) {const value = await call({op:'object',bucket:name,method:'get',key}); if (value === null) return null; return {arrayBuffer:async () => Uint8Array.from(Buffer.from(value,'base64')).buffer};}}; }
  const broker = { async fetch(url, options) {const action = new URL(url).pathname.slice(1); const value = await call({op:'broker',action,body:JSON.parse(options.body)}); return Response.json(value); }};
  return {db,state:bucket('state'),artifacts:bucket('artifacts'),broker};
}

import assert from "node:assert/strict";

// The selected token must be explicit after re-enrollment: a pool can retain
// earlier consumed join tokens alongside its current listener identity.
export function listenerRowsQuery(pool, token) {
  assert.match(pool, /^apool-[a-f0-9-]{36}$/);
  if (token !== undefined) assert.match(token, /^at-[a-f0-9-]{36}$/);
  return `SELECT n.listener_id, l.heartbeat_at, l.expires_at, l.revoked, t.id, t.use_count, unixepoch() FROM listener_names n JOIN private_listeners l ON l.id=n.listener_id JOIN listener_join_tokens t ON t.pool_id=n.pool_id AND t.use_count=1 WHERE n.pool_id='${pool}'${token === undefined ? "" : ` AND t.id='${token}'`} ORDER BY n.listener_id,t.id`;
}

// Explicitly journal before each external side effect. An interrupted token
// creation or installation is ambiguous and cannot be retried automatically.
export async function prepareListenerRejoin({pool, rows, readReceipt, writeReceipt, createToken, installToken}) {
  const ids = new Set(rows.map(row => row[0]));
  assert.equal(ids.size, 1, "Rejoin requires the existing fixture listener");
  let record = await readReceipt();
  if (!record) {
    assert.ok(rows.every(row => row[2] <= row[6] && row[3] === 0), "Rejoin requires an expired, nonrevoked listener");
    await writeReceipt({status:"creating", pool}, true);
    const token = await createToken();
    assert.match(token.id, /^at-[a-f0-9-]{36}$/);
    assert.match(token.attributes?.token ?? "", /^at-[A-Za-z0-9_-]{43}$/, "Invalid rejoin token response");
    await writeReceipt({status:"installing", pool, token:token.id});
    await installToken(token.attributes.token);
    record = {status:"installed", pool, token:token.id};
    await writeReceipt(record);
  }
  assert.equal(record.pool, pool, "Rejoin receipt belongs to another pool");
  assert.equal(record.status, "installed", "Incomplete rejoin token installation requires operator reconciliation");
  assert.match(record.token ?? "", /^at-[a-f0-9-]{36}$/);
  return {token:record.token, listenerIDs:ids};
}

export function qualifiedListener(rows, pool, expectedToken) {
  if (!rows.length) return null;
  assert.equal(rows.length, 1, "Listener enrollment is ambiguous");
  const [id, heartbeat, expiry, revoked, token, uses, now] = rows[0];
  assert.match(id, /^listener-[a-f0-9-]{36}$/); assert.match(token, /^at-[a-f0-9-]{36}$/);
  if (expectedToken !== undefined) assert.equal(token, expectedToken, "Listener proof used a different join token");
  if (!Number.isSafeInteger(heartbeat) || heartbeat < now - 60 || expiry <= now || revoked !== 0 || uses !== 1) return null;
  return {id, pool, token};
}

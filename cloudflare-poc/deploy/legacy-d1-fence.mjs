// Proposed 0004 cutover fence. Run only as one atomic D1 batch after checking
// the live schema against this exact allowlist. It blocks old application
// writes; it is not an R2, Durable Object, queue, or provider-action fence.
export const legacyTables = Object.freeze([
  "workspaces", "workspace_tokens", "state_versions", "transfers", "audit", "outbox",
  "managed_runs", "run_attempts", "secret_versions", "secret_access", "private_listeners", "listener_nonces",
]);
const operations = Object.freeze(["INSERT", "UPDATE", "DELETE"]);
const name = (table, operation) => `tp_cutover_${table}_${operation.toLowerCase()}`;

// The old application never writes d1_migrations, sqlite_sequence, or _cf_KV.
// Direct DB operators and any unexpected tables must be stopped separately.
export function validateLegacyTables(tables) {
  const expected = [...legacyTables].sort();
  const actual = tables.filter(table => !["d1_migrations", "sqlite_sequence", "_cf_KV"].includes(table)).sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("Unexpected primary schema; refusing cutover fence");
}

export function createFenceStatements() {
  return legacyTables.flatMap(table => operations.map(operation =>
    `CREATE TRIGGER "${name(table, operation)}" BEFORE ${operation} ON "${table}" BEGIN SELECT RAISE(ABORT, 'primary cutover write fence'); END`));
}

// Only apply these to an offline clone; never remove the old database fence
// merely because a new deployment is serving requests.
export function removeCloneFenceStatements() {
  return legacyTables.flatMap(table => operations.map(operation => `DROP TRIGGER "${name(table, operation)}"`));
}

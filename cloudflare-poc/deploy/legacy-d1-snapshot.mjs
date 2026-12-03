import { createHash } from "node:crypto";
import { legacyTables, validateLegacyTables } from "./legacy-d1-fence.mjs";

const tables = [...legacyTables, "d1_migrations"];
const identifier = value => `"${value.replaceAll('"', '""')}"`;

// Keep values inside the database until converted into type-tagged strings.
// In particular, JSON numbers would lose precision for 64-bit SQLite integers.
function valueExpression(column) {
  const name = identifier(column);
  return `typeof(${name}), CASE WHEN typeof(${name})='null' THEN NULL ELSE hex(CAST(${name} AS BLOB)) END`;
}

/** Capture a content fingerprint from an independently fenced legacy D1.
 * query(id, sql, params) must return all rows or throw on any API failure.
 * A later snapshot may pass the original columns to compare an upgraded DB.
 * `migrationPrefixCount` hashes only that many original migration rows; callers
 * must independently verify the complete upgraded migration ledger.
 */
export async function legacySnapshot(query, id, originalColumns, { migrationPrefixCount } = {}) {
  if (migrationPrefixCount !== undefined && (!Number.isSafeInteger(migrationPrefixCount) || migrationPrefixCount < 0)) {
    throw new Error("Invalid migration prefix count");
  }
  const names = await query(id, "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name", []);
  if (!originalColumns) validateLegacyTables(names.map(row => row.name));
  const snapshot = { tables: {} };
  if (!originalColumns) {
    const schema = await query(id, "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE type IN ('table','trigger','index')" +
      " AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'tp_cutover_%' AND name <> '_cf_KV' ORDER BY type,name", []);
    const canonicalSchema = schema.map(row => [row.type, row.name, row.tbl_name, row.sql]);
    snapshot.schema = createHash("sha256").update(JSON.stringify(canonicalSchema)).digest("hex");
  }
  for (const table of tables) {
    const info = await query(id, `PRAGMA table_info(${identifier(table)})`, []);
    if (!info.length) throw new Error(`Missing legacy table ${table}`);
    const available = new Set(info.map(column => column.name));
    const columns = originalColumns?.[table] ?? info.map(column => column.name);
    if (!columns.length || columns.some(column => !available.has(column))) throw new Error(`Missing legacy columns in ${table}`);
    const hash = createHash("sha256");
    let cursor = null;
    let count = 0;
    for (;;) {
      const remaining = table === "d1_migrations" && migrationPrefixCount !== undefined ? migrationPrefixCount - count : 100;
      if (remaining === 0) break;
      const pageSize = Math.min(100, remaining);
      const where = cursor === null ? "" : "WHERE rowid > CAST(? AS INTEGER)";
      const rows = await query(id, `SELECT CAST(rowid AS TEXT) AS cursor, json_array(${columns.map(valueExpression).join(",")}) AS value` +
        ` FROM ${identifier(table)} ${where} ORDER BY rowid LIMIT ${pageSize}`, cursor === null ? [] : [cursor]);
      for (const row of rows) {
        if (typeof row.cursor !== "string" || typeof row.value !== "string") throw new Error(`Invalid ${table} row`);
        const fields = JSON.parse(row.value);
        if (!Array.isArray(fields) || fields.length !== columns.length * 2) throw new Error(`Invalid ${table} field encoding`);
        if (fields.some((value, index) => index % 2 === 0 && value === "real")) {
          throw new Error(`REAL values in ${table} require a bit-exact comparison`);
        }
        const bytes = Buffer.from(row.value);
        const length = Buffer.alloc(8);
        length.writeBigUInt64BE(BigInt(bytes.length));
        hash.update(length).update(bytes);
        cursor = row.cursor;
        count++;
      }
      if (rows.length < pageSize) break;
    }
    snapshot.tables[table] = { columns, count, sha256: hash.digest("hex") };
  }
  return snapshot;
}

export function assertLegacyRowsEqual(expected, actual) {
  for (const table of tables) {
    const left = expected.tables[table];
    const right = actual.tables[table];
    if (!left || !right || JSON.stringify(left) !== JSON.stringify(right)) throw new Error(`Legacy table ${table} differs`);
  }
}

export function legacyColumns(snapshot) {
  return Object.fromEntries(tables.map(table => [table, snapshot.tables[table].columns]));
}

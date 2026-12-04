// Fixture-only request gate; it does not atomically fence in-flight writes.
export async function targetWritable(db) {
  try { const row = await db.prepare('SELECT writable FROM recovery_gate WHERE id=1').first(); return row?.writable === 1; }
  catch { return false; }
}

const verbs = ["INSERT", "UPDATE", "DELETE"];
const token = /^[a-z0-9-]{8,96}$/;
const name = /^[a-z][a-z_0-9]*$/;
const prepare = (db, sql, ...values) => db.prepare(sql).bind(...values);

function check(value) {
  if (typeof value !== "string" || !token.test(value)) throw new Error("Invalid fixture identifier");
}

async function tables(db) {
  const { results } = await db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all();
  return results.map(row => row.name).filter(table => !/^(sqlite_|_cf_|d1_migrations$|recovery_)/.test(table));
}

function triggerName(table, operation) {
  if (!name.test(table)) throw new Error("Invalid application table");
  return "recovery_fence_" + table + "_" + operation.toLowerCase();
}

export async function installFence(db, node, writable, precedingStatements = []) {
  check(node);
  const application = await tables(db);
  if (!application.includes("workspaces") || !application.includes("state_versions")) {
    throw new Error("Unexpected recovery database");
  }
  await db.batch([
    ...precedingStatements,
    db.prepare("CREATE TABLE recovery_gate (id INTEGER PRIMARY KEY CHECK(id=1), node TEXT NOT NULL UNIQUE, epoch INTEGER NOT NULL, writable INTEGER NOT NULL CHECK(writable IN (0,1)))"),
    prepare(db, "INSERT INTO recovery_gate VALUES (1,?,1,?)", node, +writable),
    ...application.flatMap(table => verbs.map(verb => db.prepare(
      "CREATE TRIGGER " + triggerName(table, verb) + " BEFORE " + verb + " ON " + table +
      " WHEN NOT EXISTS (SELECT 1 FROM recovery_gate WHERE id=1 AND writable=1) " +
      "BEGIN SELECT RAISE(ABORT,'Recovery writer is fenced'); END"))),
  ]);
}

export async function assertFenced(db, node) {
  const gate = await prepare(db, "SELECT epoch,writable FROM recovery_gate WHERE node=?", node).first();
  if (!gate || gate.writable !== 0) throw new Error("Recovery writer is not fenced");
  const expected = (await tables(db)).flatMap(table => verbs.map(verb => triggerName(table, verb))).sort();
  const response = await db.prepare(
    "SELECT name FROM sqlite_schema WHERE type='trigger' AND name LIKE 'recovery_fence_%' ORDER BY name").all();
  if (JSON.stringify(expected) !== JSON.stringify(response.results.map(row => row.name))) {
    throw new Error("Recovery database fence is incomplete");
  }
  return gate;
}

export async function closeWriter(db, node) {
  const row = await prepare(db, "UPDATE recovery_gate SET writable=0 WHERE node=? RETURNING epoch", node).first();
  if (!row) throw new Error("Unknown recovery writer");
  return assertFenced(db, node);
}

export async function initializeAuthority(db, node) {
  check(node);
  await db.batch([
    db.prepare("CREATE TABLE recovery_writer (id INTEGER PRIMARY KEY CHECK(id=1), node TEXT NOT NULL, epoch INTEGER NOT NULL, operation TEXT)"),
    prepare(db, "INSERT INTO recovery_writer VALUES (1,?,1,NULL)", node),
  ]);
}

// The target is sealed and fenced during independent verification. Trusted fixture
// operators own the only D1 handles with permission to alter these tables.
export async function promote({ authority, source, target, sourceNode, targetNode, operation, sequence, verify }) {
  for (const value of [sourceNode, targetNode, operation]) check(value);
  if (sourceNode === targetNode) throw new Error("Recovery nodes must be distinct");
  const sourceGate = await assertFenced(source, sourceNode);
  const current = await authority.prepare("SELECT node,epoch,operation FROM recovery_writer WHERE id=1").first();
  const resumed = current?.node === targetNode && current.operation === operation;
  if (!resumed && (current?.node !== sourceNode || current.epoch !== sourceGate.epoch)) {
    throw new Error("Writer authority already changed");
  }
  const checkpoint = await target.prepare("SELECT sequence,sealed FROM recovery_follower WHERE id=1").first();
  if (!checkpoint || checkpoint.sealed !== 1 || checkpoint.sequence !== sequence) {
    throw new Error("Follower is not sealed at the selected checkpoint");
  }
  if (resumed) {
    const gate = await prepare(target, "SELECT epoch,writable FROM recovery_gate WHERE node=?", targetNode).first();
    if (gate?.epoch === current.epoch && gate.writable === 1) return current.epoch;
  }
  await assertFenced(target, targetNode);
  await verify();
  const winner = resumed ? current : await prepare(authority,
    "UPDATE recovery_writer SET node=?,epoch=epoch+1,operation=? " +
    "WHERE id=1 AND node=? AND epoch=? RETURNING epoch", targetNode, operation, sourceNode, sourceGate.epoch).first();
  if (!winner) throw new Error("Another promotion won");
  const opened = await prepare(target,
    "UPDATE recovery_gate SET writable=1,epoch=? WHERE node=? AND writable=0 RETURNING epoch",
    winner.epoch, targetNode).first();
  if (!opened) throw new Error("Target gate changed during promotion");
  return opened.epoch;
}

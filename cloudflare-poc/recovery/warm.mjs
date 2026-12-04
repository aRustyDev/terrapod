import { digestBytes } from "./receipts.mjs";

const stateFields = [
  "id", "workspace_id", "actor", "fence", "serial", "lineage", "md5", "grant_expires",
  "committed_at", "upload_id", "object_key", "plain_size", "sha256", "created_at",
];
const transferFields = ["id", "version_id", "wrapped_key", "expires_at"];
const lockFields = ["id", "fence", "lock_owner", "lock_id", "lock_reason"];
const tokenFields = ["hash", "workspace_id", "principal"];
const jsonRow = (fields, table) => "json_object(" + fields.map(field => "'" + field + "'," + table + "." + field).join(",") + ")";
const statement = (db, sql, ...values) => db.prepare(sql).bind(...values);
const insert = (db, table, fields, row) => statement(db,
  "INSERT INTO " + table + " (" + fields.join(",") + ") VALUES (" + fields.map(() => "?").join(",") + ")",
  ...fields.map(field => row[field]));

export async function installJournal(db) {
  const trigger = (name, timing, kind, payload) =>
    "CREATE TRIGGER recovery_" + name + " " + timing +
    " BEGIN INSERT INTO recovery_journal (kind,payload) VALUES ('" + kind + "'," + payload + "); END";
  const transfer = "(SELECT " + jsonRow(transferFields, "t") + " FROM transfers t WHERE t.id=NEW.upload_id)";
  await db.batch([
    "CREATE TABLE recovery_journal (sequence INTEGER PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL)",
    "CREATE TRIGGER recovery_ordinary_state_only BEFORE UPDATE OF committed_at ON state_versions " +
      "WHEN OLD.committed_at IS NULL AND NEW.committed_at IS NOT NULL AND " +
      "(NEW.operator_kind IS NOT NULL OR NEW.recovery_reason IS NOT NULL OR NEW.actor LIKE 'run:%' OR NEW.identity_token_hash IS NOT NULL) " +
      "BEGIN SELECT RAISE(ABORT,'Warm fixture only supports ordinary local state commits'); END",
    trigger("state_commit", "AFTER UPDATE OF committed_at ON state_versions WHEN OLD.committed_at IS NULL AND NEW.committed_at IS NOT NULL",
      "commit", "json_object('state'," + jsonRow(stateFields, "NEW") + ",'transfer',json(" + transfer + "))"),
    trigger("state_tombstone", "AFTER UPDATE OF deleted_at ON state_versions WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL",
      "tombstone", jsonRow(["id", "deleted_at", "deleted_by"], "NEW")),
    trigger("workspace_lock", "AFTER UPDATE OF lock_owner, fence, lock_id, lock_reason ON workspaces WHEN " +
      lockFields.slice(1).map(field => "OLD." + field + " IS NOT NEW." + field).join(" OR "), "lock", jsonRow(lockFields, "NEW")),
    trigger("token_create", "AFTER INSERT ON workspace_tokens", "token", jsonRow(tokenFields, "NEW")),
    trigger("token_revoke", "AFTER DELETE ON workspace_tokens", "revoke", jsonRow(tokenFields, "OLD")),
  ].map(sql => db.prepare(sql)));
}

export async function readJournal(db, after, limit = 50) {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("Invalid recovery journal page");
  }
  return (await statement(db,
    "SELECT sequence,kind,payload FROM recovery_journal WHERE sequence>? ORDER BY sequence LIMIT ?", after, limit).all()).results;
}

export function followerInitialization(db, sequence, { sealed = false } = {}) {
  if (!Number.isSafeInteger(sequence) || sequence < 0) throw new Error("Invalid baseline checkpoint");
  return [
    db.prepare("CREATE TABLE recovery_follower (id INTEGER PRIMARY KEY CHECK(id=1), sequence INTEGER NOT NULL, sealed INTEGER NOT NULL)"),
    db.prepare("CREATE TABLE recovery_replayed (sequence INTEGER PRIMARY KEY, digest TEXT NOT NULL)"),
    db.prepare("CREATE TRIGGER recovery_replayed_check BEFORE INSERT ON recovery_replayed " +
      "WHEN NOT EXISTS (SELECT 1 FROM recovery_follower WHERE id=1 AND sequence=NEW.sequence-1 AND sealed=0) " +
      "BEGIN SELECT RAISE(ABORT,'Follower is sealed or journal is discontinuous'); END"),
    statement(db, "INSERT INTO recovery_follower VALUES (1,?,?)", sequence, Number(sealed)),
  ];
}

export async function initializeFollower(db, sequence) {
  await db.batch(followerInitialization(db, sequence));
}

export async function followerStatus(db) {
  return db.prepare("SELECT sequence,sealed FROM recovery_follower WHERE id=1").first();
}

export async function replayJournal(db, entries, copyAndVerifyState) {
  for (const { sequence, kind, payload } of entries) {
    const digest = digestBytes(JSON.stringify([sequence, kind, payload]));
    const previous = await statement(db, "SELECT digest FROM recovery_replayed WHERE sequence=?", sequence).first();
    if (previous) {
      if (previous.digest !== digest) throw new Error("Conflicting recovery journal entry");
      continue;
    }
    const follower = await followerStatus(db);
    if (!follower || follower.sealed || follower.sequence + 1 !== sequence) {
      throw new Error("Follower is sealed or journal is discontinuous");
    }
    const row = JSON.parse(payload);
    let changes;
    switch (kind) {
      case "commit": {
        const { state, transfer } = row;
        if (!state.committed_at || !state.object_key || transfer?.version_id !== state.id || state.upload_id !== transfer.id) {
          throw new Error("Incomplete state journal entry");
        }
        await copyAndVerifyState(state, transfer);
        changes = [
          insert(db, "state_versions", stateFields, state),
          insert(db, "transfers", transferFields, transfer),
          statement(db, "UPDATE workspaces SET latest_version=?,state_diverged=0 WHERE id=?", state.id, state.workspace_id),
          statement(db, "INSERT INTO audit VALUES (?,?,?,'state.commit',?)",
            state.id, state.workspace_id, state.actor, state.committed_at),
          statement(db, "INSERT INTO outbox (id,workspace_id,kind,created_at) VALUES (?,?,'state.committed',?)",
            state.id, state.workspace_id, state.committed_at),
        ];
        break;
      }
      case "tombstone":
        changes = [statement(db, "UPDATE state_versions SET deleted_at=?,deleted_by=? WHERE id=?", row.deleted_at, row.deleted_by, row.id)];
        break;
      case "lock":
        changes = [statement(db, "UPDATE workspaces SET fence=?,lock_owner=?,lock_id=?,lock_reason=? WHERE id=?",
          row.fence, row.lock_owner, row.lock_id, row.lock_reason, row.id)];
        break;
      case "token":
        changes = [insert(db, "workspace_tokens", tokenFields, row)];
        break;
      case "revoke":
        changes = [statement(db, "DELETE FROM workspace_tokens WHERE hash=?", row.hash)];
        break;
      default:
        throw new Error("Unknown recovery journal entry");
    }
    await db.batch([
      statement(db, "INSERT INTO recovery_replayed VALUES (?,?)", sequence, digest),
      ...changes,
      statement(db, "UPDATE recovery_follower SET sequence=? WHERE id=1", sequence),
    ]);
  }
}

export async function sealFollower(db, sequence) {
  const result = await statement(db,
    "UPDATE recovery_follower SET sealed=1 WHERE id=1 AND sequence=? RETURNING sequence", sequence).first();
  if (!result) throw new Error("Follower checkpoint has changed");
}

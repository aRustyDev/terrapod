CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  execution_mode TEXT NOT NULL DEFAULT 'remote' CHECK (execution_mode IN ('local', 'remote')),
  lock_owner TEXT,
  fence INTEGER NOT NULL DEFAULT 0,
  latest_version TEXT,
  state_diverged INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE workspace_tokens (
  hash TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  principal TEXT NOT NULL
);

CREATE TABLE state_versions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  actor TEXT NOT NULL,
  fence INTEGER NOT NULL,
  serial INTEGER NOT NULL CHECK (serial >= 0),
  lineage TEXT NOT NULL,
  md5 TEXT NOT NULL,
  grant_expires INTEGER NOT NULL,
  committed_at INTEGER,
  upload_id TEXT,
  object_key TEXT,
  plain_size INTEGER,
  sha256 TEXT,
  created_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX state_serial_committed ON state_versions(workspace_id, serial)
  WHERE committed_at IS NOT NULL;
CREATE INDEX state_by_workspace ON state_versions(workspace_id, committed_at DESC, serial DESC);

CREATE TABLE transfers (
  id TEXT PRIMARY KEY,
  version_id TEXT NOT NULL REFERENCES state_versions(id),
  wrapped_key TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  cleaned_at INTEGER
);
CREATE INDEX transfers_cleanup ON transfers(expires_at) WHERE cleaned_at IS NULL;

CREATE TABLE audit (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE outbox (
  id TEXT PRIMARY KEY REFERENCES audit(id),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER
);
CREATE INDEX outbox_pending ON outbox(created_at, id) WHERE delivered_at IS NULL;

CREATE TRIGGER workspace_lock_audit
AFTER UPDATE OF fence ON workspaces
WHEN OLD.fence <> NEW.fence
BEGIN
  INSERT INTO audit VALUES (
    NEW.id || ':fence:' || NEW.fence, NEW.id,
    COALESCE(NEW.lock_owner, OLD.lock_owner), CASE WHEN NEW.lock_owner IS NULL THEN 'state.unlock' ELSE 'state.lock' END,
    unixepoch()
  );
END;

CREATE TRIGGER state_commit_ownership
AFTER UPDATE OF committed_at ON state_versions
WHEN OLD.committed_at IS NULL AND NEW.committed_at IS NOT NULL
BEGIN
  UPDATE workspaces SET latest_version = NEW.id, state_diverged = 0 WHERE id = NEW.workspace_id;
  INSERT INTO audit VALUES (NEW.id, NEW.workspace_id, NEW.actor, 'state.commit', NEW.committed_at);
  INSERT INTO outbox (id, workspace_id, kind, created_at)
  VALUES (NEW.id, NEW.workspace_id, 'state.committed', NEW.committed_at);
END;

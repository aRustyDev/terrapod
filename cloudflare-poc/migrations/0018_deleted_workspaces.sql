ALTER TABLE workspaces ADD COLUMN deleted_at INTEGER;
ALTER TABLE workspaces ADD COLUMN deleted_by TEXT;
ALTER TABLE state_versions ADD COLUMN source_version_id TEXT REFERENCES state_versions(id);

CREATE TABLE deleted_workspaces (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
  original_name TEXT NOT NULL,
  deleted_at INTEGER NOT NULL,
  deleted_by TEXT NOT NULL,
  restored_workspace_id TEXT REFERENCES workspaces(id)
);

CREATE TABLE state_object_deletion_claims (
  object_key TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TRIGGER claimed_object_reject_state_insert
BEFORE INSERT ON state_versions
WHEN NEW.object_key IS NOT NULL AND EXISTS
  (SELECT 1 FROM state_object_deletion_claims WHERE object_key = NEW.object_key)
BEGIN
  SELECT RAISE(ABORT, 'state object is being deleted');
END;

CREATE TRIGGER claimed_object_reject_state_update
BEFORE UPDATE OF object_key ON state_versions
WHEN NEW.object_key IS NOT NULL AND EXISTS
  (SELECT 1 FROM state_object_deletion_claims WHERE object_key = NEW.object_key)
BEGIN
  SELECT RAISE(ABORT, 'state object is being deleted');
END;

CREATE TRIGGER claimed_object_reject_workspace_deletion
BEFORE UPDATE OF deleted_at ON workspaces
WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND EXISTS (
  SELECT 1 FROM state_versions s JOIN state_object_deletion_claims c ON c.object_key = s.object_key
  WHERE s.workspace_id = NEW.id
)
BEGIN
  SELECT RAISE(ABORT, 'state object is being deleted');
END;

DROP TRIGGER workspace_lock_audit;
CREATE TRIGGER workspace_lock_audit
AFTER UPDATE OF fence ON workspaces
WHEN OLD.fence <> NEW.fence AND NEW.deleted_at IS NULL
BEGIN
  INSERT INTO audit VALUES (
    NEW.id || ':fence:' || NEW.fence, NEW.id,
    COALESCE(NEW.lock_owner, OLD.lock_owner), CASE WHEN NEW.lock_owner IS NULL THEN 'state.unlock' ELSE 'state.lock' END,
    unixepoch()
  );
END;

CREATE TRIGGER workspace_deleted_audit
AFTER UPDATE OF deleted_at ON workspaces
WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
BEGIN
  INSERT INTO deleted_workspaces (workspace_id, original_name, deleted_at, deleted_by)
    VALUES (NEW.id, OLD.name, NEW.deleted_at, NEW.deleted_by);
  INSERT INTO audit VALUES (NEW.id || ':deleted', NEW.id, NEW.deleted_by, 'workspace.delete', NEW.deleted_at);
  DELETE FROM workspace_tokens WHERE workspace_id = NEW.id;
  DELETE FROM identity_grants WHERE workspace_id = NEW.id;
END;

CREATE TRIGGER deleted_workspace_reject_run
BEFORE INSERT ON managed_runs
WHEN EXISTS (SELECT 1 FROM workspaces WHERE id = NEW.workspace_id AND deleted_at IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'workspace is deleted');
END;

CREATE TRIGGER deleted_workspace_reject_state
BEFORE INSERT ON state_versions
WHEN EXISTS (SELECT 1 FROM workspaces WHERE id = NEW.workspace_id AND deleted_at IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'workspace is deleted');
END;

CREATE TRIGGER deleted_workspace_reject_state_commit
BEFORE UPDATE OF committed_at ON state_versions
WHEN OLD.committed_at IS NULL AND NEW.committed_at IS NOT NULL AND EXISTS
  (SELECT 1 FROM workspaces WHERE id = NEW.workspace_id AND deleted_at IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'workspace is deleted');
END;

CREATE TRIGGER restored_state_audit
AFTER INSERT ON state_versions
WHEN NEW.source_version_id IS NOT NULL AND NEW.committed_at IS NOT NULL
BEGIN
  INSERT INTO audit VALUES (NEW.id, NEW.workspace_id, NEW.actor, 'state.restore', unixepoch());
  INSERT INTO outbox (id, workspace_id, kind, created_at)
    VALUES (NEW.id, NEW.workspace_id, 'state.restored', unixepoch());
END;

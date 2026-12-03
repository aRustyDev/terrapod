ALTER TABLE state_versions ADD COLUMN deleted_at INTEGER;
ALTER TABLE state_versions ADD COLUMN deleted_by TEXT;
ALTER TABLE state_versions ADD COLUMN deletion_cleaned_at INTEGER;

CREATE INDEX state_deletion_pending ON state_versions(deleted_at, id)
  WHERE deleted_at IS NOT NULL AND deletion_cleaned_at IS NULL;

CREATE TRIGGER state_version_delete_audit
AFTER UPDATE OF deleted_at ON state_versions
WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL
BEGIN
  INSERT INTO audit VALUES (
    NEW.id || ':delete', NEW.workspace_id, NEW.deleted_by, 'state.delete', NEW.deleted_at
  );
END;

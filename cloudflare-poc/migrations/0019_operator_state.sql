ALTER TABLE state_versions ADD COLUMN operator_kind TEXT CHECK (operator_kind IN ('manual', 'rollback'));
ALTER TABLE state_versions ADD COLUMN operator_principal TEXT;
ALTER TABLE state_versions ADD COLUMN operator_source TEXT REFERENCES state_versions(id);
ALTER TABLE state_versions ADD COLUMN operator_reason TEXT;

CREATE TRIGGER operator_state_reserve
AFTER INSERT ON state_versions
WHEN NEW.operator_kind IS NOT NULL
BEGIN
  UPDATE workspaces SET lock_owner = NEW.actor, fence = NEW.fence
    WHERE id = NEW.workspace_id AND lock_owner IS NULL AND fence = NEW.fence - 1;
  INSERT INTO audit VALUES (NEW.id || ':reserve', NEW.workspace_id, NEW.operator_principal,
    'state.' || NEW.operator_kind || '.reserved', NEW.created_at);
END;

CREATE TRIGGER operator_state_release
AFTER UPDATE OF committed_at ON state_versions
WHEN OLD.committed_at IS NULL AND NEW.committed_at IS NOT NULL AND NEW.operator_kind IS NOT NULL
BEGIN
  UPDATE workspaces SET lock_owner = NULL, fence = fence + 1
    WHERE id = NEW.workspace_id AND lock_owner = NEW.actor AND fence = NEW.fence;
  INSERT INTO audit VALUES (NEW.id || ':operator', NEW.workspace_id, NEW.operator_principal,
    'state.' || NEW.operator_kind || '.committed', NEW.committed_at);
END;

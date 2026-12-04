ALTER TABLE configure_runs ADD COLUMN parent_run_id TEXT REFERENCES managed_runs(id);
ALTER TABLE configure_runs ADD COLUMN archive_transfer_id TEXT REFERENCES configuration_transfers(id);
ALTER TABLE configure_runs ADD COLUMN archive_plain_size INTEGER;
ALTER TABLE configure_runs ADD COLUMN archive_configuration_id TEXT REFERENCES configuration_versions(id);
ALTER TABLE run_attempts ADD COLUMN apply_retired_at INTEGER;

CREATE UNIQUE INDEX configure_parent_run ON configure_runs(parent_run_id) WHERE parent_run_id IS NOT NULL;

CREATE TABLE workspace_configure_handoffs (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
  pool TEXT NOT NULL,
  spec TEXT NOT NULL,
  deadline_seconds INTEGER NOT NULL
);

DROP TRIGGER configure_reserve;

CREATE TRIGGER configure_reserve
BEFORE INSERT ON configure_runs
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM workspaces w WHERE w.id = NEW.workspace_id AND w.state_diverged = 0 AND w.deleted_at IS NULL
    AND ((NEW.parent_run_id IS NULL AND w.lock_owner IS NULL) OR
      (NEW.parent_run_id IS NOT NULL AND w.lock_owner = 'run:' || NEW.parent_run_id AND EXISTS (
        SELECT 1 FROM managed_runs r WHERE r.id = NEW.parent_run_id AND r.workspace_id = w.id
        AND r.status = 'applying' AND r.lease_expires > unixepoch()
      )))
  ) THEN RAISE(ABORT, 'workspace unavailable') END;
  UPDATE workspaces SET lock_owner = 'configure:' || NEW.id, fence = fence + (NEW.parent_run_id IS NULL)
    WHERE id = NEW.workspace_id;
END;

CREATE TRIGGER configure_retire_apply
AFTER INSERT ON configure_runs
WHEN NEW.parent_run_id IS NOT NULL
BEGIN
  UPDATE run_attempts SET apply_retired_at = unixepoch(),
    artifact_token_expires = unixepoch() + 120
    WHERE run_id = NEW.parent_run_id AND phase = 'apply'
    AND nonce = (SELECT lease_nonce FROM managed_runs WHERE id = NEW.parent_run_id);
  UPDATE managed_runs SET status = 'applied', lease_hash = NULL, lease_nonce = NULL,
    lease_expires = NULL, updated_at = unixepoch() WHERE id = NEW.parent_run_id;
END;

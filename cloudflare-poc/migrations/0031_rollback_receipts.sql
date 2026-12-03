DROP TRIGGER operator_state_receipt_commit;
CREATE TRIGGER operator_state_receipt_commit
AFTER UPDATE OF committed_at ON state_versions
WHEN OLD.committed_at IS NULL AND NEW.committed_at IS NOT NULL
  AND NEW.operator_kind IN ('manual', 'rollback') AND NEW.operator_input_sha256 IS NOT NULL
BEGIN
  INSERT INTO operator_state_receipts (workspace_id, principal_id, input_sha256, version_id, previous_version)
  VALUES (NEW.workspace_id, NEW.operator_principal, NEW.operator_input_sha256, NEW.id, NEW.operator_previous_version)
  ON CONFLICT (workspace_id, principal_id, input_sha256) DO UPDATE SET
    version_id = excluded.version_id, previous_version = excluded.previous_version;
END;

CREATE TRIGGER rollback_discard_stale_plans
AFTER UPDATE OF committed_at ON state_versions
WHEN OLD.committed_at IS NULL AND NEW.committed_at IS NOT NULL AND NEW.operator_kind = 'rollback'
BEGIN
  UPDATE managed_runs SET status = 'cancelled', discarded = 1, updated_at = NEW.committed_at
    WHERE workspace_id = NEW.workspace_id AND base_version IS NOT NEW.id AND plan_only = 0
      AND status IN ('queued', 'planning', 'planned', 'apply_queued');
END;

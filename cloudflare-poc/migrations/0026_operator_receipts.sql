ALTER TABLE state_versions ADD COLUMN operator_input_sha256 TEXT;
ALTER TABLE state_versions ADD COLUMN operator_previous_version TEXT REFERENCES state_versions(id);

CREATE TABLE operator_state_receipts (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  principal_id TEXT NOT NULL,
  input_sha256 TEXT NOT NULL,
  version_id TEXT NOT NULL REFERENCES state_versions(id),
  previous_version TEXT REFERENCES state_versions(id),
  PRIMARY KEY (workspace_id, principal_id, input_sha256)
);

CREATE TRIGGER operator_state_receipt_commit
AFTER UPDATE OF committed_at ON state_versions
WHEN OLD.committed_at IS NULL AND NEW.committed_at IS NOT NULL
  AND NEW.operator_kind = 'manual' AND NEW.operator_input_sha256 IS NOT NULL
BEGIN
  INSERT INTO operator_state_receipts (workspace_id, principal_id, input_sha256, version_id, previous_version)
  VALUES (NEW.workspace_id, NEW.operator_principal, NEW.operator_input_sha256, NEW.id, NEW.operator_previous_version)
  ON CONFLICT (workspace_id, principal_id, input_sha256) DO UPDATE SET
    version_id = excluded.version_id, previous_version = excluded.previous_version;
END;

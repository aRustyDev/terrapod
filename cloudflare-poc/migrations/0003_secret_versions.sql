CREATE TABLE secret_versions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

ALTER TABLE managed_runs ADD COLUMN secret_version TEXT REFERENCES secret_versions(id);

CREATE TABLE secret_access (
  run_id TEXT NOT NULL REFERENCES managed_runs(id),
  secret_version TEXT NOT NULL REFERENCES secret_versions(id),
  accessed_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, secret_version)
);

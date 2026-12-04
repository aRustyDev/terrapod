CREATE TABLE configuration_versions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  actor TEXT NOT NULL,
  source TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'uploaded')),
  auto_queue_runs INTEGER NOT NULL CHECK (auto_queue_runs IN (0, 1)),
  speculative INTEGER NOT NULL CHECK (speculative IN (0, 1)),
  grant_expires INTEGER NOT NULL,
  object_key TEXT,
  size INTEGER,
  created_at INTEGER NOT NULL,
  uploaded_at INTEGER
);
CREATE INDEX configuration_versions_workspace ON configuration_versions(workspace_id, created_at DESC, id);
ALTER TABLE managed_runs ADD COLUMN configuration_version_id TEXT REFERENCES configuration_versions(id);

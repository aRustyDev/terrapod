CREATE TABLE upstream_artifact_uploads (
  object_key TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES managed_runs(id),
  phase TEXT NOT NULL CHECK (phase IN ('plan', 'apply')),
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('writing', 'deleting')),
  checked_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX upstream_artifact_uploads_cleanup ON upstream_artifact_uploads(status, expires_at, checked_at);

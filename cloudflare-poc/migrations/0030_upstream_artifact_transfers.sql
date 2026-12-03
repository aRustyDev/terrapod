ALTER TABLE run_attempts ADD COLUMN log_transfer_id TEXT;
ALTER TABLE run_attempts ADD COLUMN log_plain_size INTEGER;
ALTER TABLE run_attempts ADD COLUMN upstream_json_transfer_id TEXT;
ALTER TABLE run_attempts ADD COLUMN upstream_json_plain_size INTEGER;
CREATE TABLE upstream_artifact_transfers (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES managed_runs(id),
  phase TEXT NOT NULL CHECK (phase IN ('plan','apply')),
  kind TEXT NOT NULL CHECK (kind IN ('plan-log','apply-log','plan-json-output')),
  nonce TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  staging_key TEXT NOT NULL UNIQUE,
  object_key TEXT NOT NULL UNIQUE,
  wrapped_key TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  committed_at INTEGER,
  checked_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX upstream_artifact_transfers_cleanup ON upstream_artifact_transfers(expires_at,checked_at);

CREATE TABLE run_unchanged_receipts (
  run_id TEXT PRIMARY KEY REFERENCES managed_runs(id),
  lease_hash TEXT NOT NULL,
  lease_nonce TEXT NOT NULL,
  baseline_version TEXT NOT NULL REFERENCES state_versions(id),
  fence INTEGER NOT NULL,
  compact_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

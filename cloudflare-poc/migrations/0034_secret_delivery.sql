ALTER TABLE secret_versions ADD COLUMN delivery TEXT NOT NULL DEFAULT 'legacy-apply' CHECK (delivery IN ('legacy-apply','plan-env','apply-env','configure-credentials'));
ALTER TABLE secret_versions ADD COLUMN ciphertext_sha256 TEXT;
ALTER TABLE managed_runs ADD COLUMN plan_secret_version TEXT REFERENCES secret_versions(id);
CREATE TABLE secret_delivery_audit (
  workspace_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  phase TEXT NOT NULL,
  attempt_nonce TEXT NOT NULL,
  fence INTEGER NOT NULL,
  secret_version TEXT NOT NULL,
  delivery TEXT NOT NULL,
  ciphertext_sha256 TEXT,
  accessed_at INTEGER NOT NULL
);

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

-- Keep the original apply-access view current for existing consumers.
CREATE TRIGGER secret_delivery_legacy_access AFTER INSERT ON secret_delivery_audit
WHEN NEW.delivery = 'legacy-apply'
BEGIN
  INSERT INTO secret_access (run_id, secret_version, accessed_at)
  VALUES (NEW.run_id, NEW.secret_version, NEW.accessed_at)
  ON CONFLICT(run_id, secret_version) DO UPDATE SET accessed_at = excluded.accessed_at;
END;

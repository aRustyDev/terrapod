ALTER TABLE run_attempts ADD COLUMN log_key TEXT;
ALTER TABLE run_attempts ADD COLUMN log_sha256 TEXT;

DROP TRIGGER managed_attempt_receipt;
CREATE TRIGGER managed_attempt_receipt
AFTER UPDATE OF lease_nonce ON managed_runs
WHEN NEW.lease_nonce IS NOT NULL AND OLD.lease_nonce IS NOT NEW.lease_nonce
BEGIN
  INSERT INTO run_attempts (run_id, phase, nonce, owner, claimed_at) VALUES (
    NEW.id, CASE WHEN NEW.status = 'planning' THEN 'plan' ELSE 'apply' END,
    NEW.lease_nonce, NEW.lease_owner, unixepoch()
  );
END;

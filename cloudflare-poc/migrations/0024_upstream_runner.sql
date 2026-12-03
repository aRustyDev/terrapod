ALTER TABLE run_attempts ADD COLUMN upstream_plan_key TEXT;
ALTER TABLE run_attempts ADD COLUMN upstream_plan_digest TEXT;
ALTER TABLE run_attempts ADD COLUMN upstream_lock_key TEXT;
ALTER TABLE run_attempts ADD COLUMN upstream_lock_digest TEXT;
ALTER TABLE run_attempts ADD COLUMN upstream_has_changes INTEGER CHECK (upstream_has_changes IN (0, 1));
ALTER TABLE run_attempts ADD COLUMN upstream_json_key TEXT;
ALTER TABLE run_attempts ADD COLUMN upstream_json_digest TEXT;
ALTER TABLE run_attempts ADD COLUMN artifact_token_hash TEXT;
ALTER TABLE run_attempts ADD COLUMN artifact_token_expires INTEGER;
UPDATE run_attempts SET artifact_token_hash=(SELECT lease_hash FROM managed_runs r WHERE r.id=run_id AND r.lease_nonce=run_attempts.nonce),
  artifact_token_expires=(SELECT lease_expires FROM managed_runs r WHERE r.id=run_id AND r.lease_nonce=run_attempts.nonce);
CREATE TRIGGER upstream_attempt_artifact_identity
AFTER INSERT ON run_attempts
BEGIN
  UPDATE run_attempts SET artifact_token_hash=(SELECT lease_hash FROM managed_runs WHERE id=NEW.run_id AND lease_nonce=NEW.nonce),
    artifact_token_expires=(SELECT lease_expires FROM managed_runs WHERE id=NEW.run_id AND lease_nonce=NEW.nonce)
    WHERE run_id=NEW.run_id AND phase=NEW.phase AND nonce=NEW.nonce;
END;
ALTER TABLE run_attempts ADD COLUMN upstream_tar_key TEXT;
ALTER TABLE run_attempts ADD COLUMN upstream_tar_digest TEXT;

ALTER TABLE managed_runs ADD COLUMN runner_policy TEXT NOT NULL DEFAULT 'hosted' CHECK (runner_policy IN ('hosted', 'private', 'either'));
ALTER TABLE managed_runs ADD COLUMN lease_owner TEXT;
ALTER TABLE managed_runs ADD COLUMN lease_nonce TEXT;
ALTER TABLE managed_runs ADD COLUMN job_name TEXT;
ALTER TABLE managed_runs ADD COLUMN job_namespace TEXT;
ALTER TABLE state_versions ADD COLUMN recovery_reason TEXT;

CREATE TABLE private_listeners (
  id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  fingerprint TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  heartbeat_at INTEGER,
  capacity INTEGER NOT NULL DEFAULT 0,
  active_runs INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE listener_nonces (
  listener_id TEXT NOT NULL REFERENCES private_listeners(id),
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (listener_id, nonce)
);

CREATE INDEX listener_nonce_expiry ON listener_nonces(expires_at);

CREATE TRIGGER state_recovery_reserve
AFTER INSERT ON state_versions
WHEN NEW.recovery_reason IS NOT NULL
BEGIN
  UPDATE workspaces SET lock_owner = NEW.actor, fence = NEW.fence WHERE id = NEW.workspace_id;
END;

DROP TRIGGER state_commit_ownership;

CREATE TRIGGER state_commit_ownership
AFTER UPDATE OF committed_at ON state_versions
WHEN OLD.committed_at IS NULL AND NEW.committed_at IS NOT NULL
BEGIN
  UPDATE workspaces SET latest_version = NEW.id, state_diverged = 0,
    lock_owner = CASE WHEN NEW.recovery_reason IS NOT NULL THEN NULL ELSE lock_owner END,
    fence = fence + (NEW.recovery_reason IS NOT NULL)
    WHERE id = NEW.workspace_id;
  INSERT INTO audit VALUES (
    NEW.id, NEW.workspace_id, CASE WHEN NEW.recovery_reason IS NOT NULL THEN 'bootstrap-admin' ELSE NEW.actor END,
    CASE WHEN NEW.recovery_reason IS NOT NULL THEN 'state.recovered' ELSE 'state.commit' END, NEW.committed_at
  );
  INSERT INTO outbox (id, workspace_id, kind, created_at)
  VALUES (NEW.id, NEW.workspace_id, 'state.committed', NEW.committed_at);
END;

CREATE TABLE run_attempts (
  run_id TEXT NOT NULL REFERENCES managed_runs(id),
  phase TEXT NOT NULL CHECK (phase IN ('plan', 'apply')),
  nonce TEXT NOT NULL UNIQUE,
  owner TEXT NOT NULL,
  claimed_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, phase)
);

CREATE TRIGGER managed_attempt_receipt
AFTER UPDATE OF lease_nonce ON managed_runs
WHEN NEW.lease_nonce IS NOT NULL AND OLD.lease_nonce IS NOT NEW.lease_nonce
BEGIN
  INSERT INTO run_attempts VALUES (
    NEW.id, CASE WHEN NEW.status = 'planning' THEN 'plan' ELSE 'apply' END,
    NEW.lease_nonce, NEW.lease_owner, unixepoch()
  );
END;

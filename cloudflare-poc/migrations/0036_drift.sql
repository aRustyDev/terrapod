CREATE TABLE workspace_drift (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  interval_seconds INTEGER NOT NULL DEFAULT 86400 CHECK(interval_seconds >= 300),
  next_check_at INTEGER NOT NULL DEFAULT 0,
  claim_token TEXT,
  claim_expires INTEGER,
  status TEXT CHECK(status IN ('drifted','no_drift','errored')),
  latest_run_id TEXT REFERENCES managed_runs(id),
  checked_at INTEGER
);
CREATE TABLE drift_runs (
  run_id TEXT PRIMARY KEY REFERENCES managed_runs(id),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  commit_sha TEXT,
  branch TEXT
);
CREATE TRIGGER drift_run_result AFTER UPDATE OF status ON managed_runs
WHEN OLD.status <> NEW.status AND NEW.status IN ('applied','failed','state_diverged')
  AND EXISTS (SELECT 1 FROM drift_runs WHERE run_id = NEW.id)
BEGIN
  UPDATE workspace_drift SET status = CASE WHEN NEW.status <> 'applied' OR NEW.has_changes IS NULL THEN 'errored'
    WHEN NEW.has_changes = 1 THEN 'drifted' ELSE 'no_drift' END,
    latest_run_id = NEW.id, checked_at = unixepoch()
  WHERE workspace_id = NEW.workspace_id;
END;
CREATE TRIGGER drift_clear_after_apply AFTER UPDATE OF status ON managed_runs
WHEN OLD.status = 'applying' AND NEW.status = 'applied' AND NEW.plan_only = 0
BEGIN
  UPDATE workspace_drift SET status = NULL, latest_run_id = NULL, checked_at = NULL
  WHERE workspace_id = NEW.workspace_id;
END;

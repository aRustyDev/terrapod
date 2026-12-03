CREATE TABLE managed_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  actor TEXT NOT NULL,
  base_version TEXT REFERENCES state_versions(id),
  status TEXT NOT NULL CHECK (status IN (
    'queued', 'planning', 'planned', 'apply_queued', 'applying', 'applied', 'failed', 'cancelled', 'state_diverged'
  )),
  plan_digest TEXT,
  lease_hash TEXT,
  lease_expires INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX managed_dispatch ON managed_runs(status, created_at, id);

CREATE TRIGGER managed_reserve_workspace
AFTER INSERT ON managed_runs
BEGIN
  UPDATE workspaces SET lock_owner = 'run:' || NEW.id, fence = fence + 1 WHERE id = NEW.workspace_id;
END;

CREATE TRIGGER managed_release_workspace
AFTER UPDATE OF status ON managed_runs
WHEN NEW.status IN ('applied', 'cancelled', 'failed', 'state_diverged') AND OLD.status <> NEW.status
BEGIN
  UPDATE workspaces SET lock_owner = NULL, fence = fence + 1,
    state_diverged = CASE WHEN NEW.status = 'state_diverged' THEN 1 ELSE state_diverged END
    WHERE id = NEW.workspace_id AND lock_owner = 'run:' || NEW.id;
END;

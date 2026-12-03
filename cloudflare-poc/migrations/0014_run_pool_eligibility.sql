ALTER TABLE workspaces ADD COLUMN pool_update_nonce TEXT;

CREATE TABLE workspace_pool_assignments (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  pool_id TEXT NOT NULL REFERENCES listener_pools(id),
  priority INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, pool_id),
  UNIQUE (workspace_id, priority)
);

CREATE TABLE run_pool_assignments (
  run_id TEXT NOT NULL REFERENCES managed_runs(id),
  pool_id TEXT NOT NULL REFERENCES listener_pools(id),
  priority INTEGER NOT NULL,
  PRIMARY KEY (run_id, pool_id)
);

CREATE TRIGGER managed_run_pool_snapshot
AFTER INSERT ON managed_runs
BEGIN
  INSERT INTO run_pool_assignments (run_id, pool_id, priority)
    SELECT NEW.id, pool_id, priority FROM workspace_pool_assignments WHERE workspace_id = NEW.workspace_id;
END;

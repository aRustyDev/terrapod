CREATE TABLE workspace_private_runner_opt_ins (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  pool_id TEXT NOT NULL REFERENCES listener_pools(id),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, pool_id)
);

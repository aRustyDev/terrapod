CREATE TABLE workspace_restore_history (
  source_workspace_id TEXT NOT NULL REFERENCES deleted_workspaces(workspace_id),
  restored_workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  restored_at INTEGER NOT NULL,
  restored_by TEXT NOT NULL,
  PRIMARY KEY (source_workspace_id, restored_workspace_id)
);
CREATE INDEX workspace_restore_history_source ON workspace_restore_history(source_workspace_id, restored_at, restored_workspace_id);
INSERT INTO workspace_restore_history (source_workspace_id, restored_workspace_id, restored_at, restored_by)
  SELECT d.workspace_id, d.restored_workspace_id, COALESCE(a.created_at, d.deleted_at), COALESCE(a.actor, d.deleted_by)
  FROM deleted_workspaces d LEFT JOIN audit a ON a.workspace_id=d.restored_workspace_id AND a.action='workspace.restore'
  WHERE d.restored_workspace_id IS NOT NULL;

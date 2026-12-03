CREATE TABLE configure_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  secret_version TEXT NOT NULL REFERENCES secret_versions(id),
  playbook TEXT NOT NULL,
  inventory TEXT NOT NULL,
  execution TEXT NOT NULL CHECK (execution IN ('hosted','private')),
  status TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
  fence INTEGER NOT NULL,
  lease_hash TEXT,
  lease_nonce TEXT,
  lease_expires INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX configure_dispatch ON configure_runs(status, execution, created_at);
CREATE TRIGGER configure_reserve AFTER INSERT ON configure_runs BEGIN
  UPDATE workspaces SET lock_owner = 'configure:' || NEW.id, fence = fence + 1 WHERE id = NEW.workspace_id;
END;
CREATE TRIGGER configure_release AFTER UPDATE OF status ON configure_runs
WHEN NEW.status IN ('succeeded','failed','cancelled') AND OLD.status <> NEW.status BEGIN
  UPDATE workspaces SET lock_owner = NULL, fence = fence + 1
    WHERE id = NEW.workspace_id AND lock_owner = 'configure:' || NEW.id AND fence = NEW.fence;
END;

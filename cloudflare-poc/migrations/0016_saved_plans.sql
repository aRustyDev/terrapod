ALTER TABLE managed_runs ADD COLUMN save_plan INTEGER NOT NULL DEFAULT 0 CHECK (save_plan IN (0, 1));

DROP TRIGGER managed_reserve_workspace;
CREATE TRIGGER managed_reserve_workspace
AFTER INSERT ON managed_runs
WHEN NEW.save_plan = 0
BEGIN
  UPDATE workspaces SET lock_owner = 'run:' || NEW.id, fence = fence + 1 WHERE id = NEW.workspace_id;
END;

CREATE TRIGGER managed_saved_plan_acquire_workspace
AFTER UPDATE OF status ON managed_runs
WHEN OLD.status = 'planned' AND NEW.status = 'apply_queued' AND NEW.save_plan = 1
BEGIN
  UPDATE workspaces SET lock_owner = 'run:' || NEW.id, fence = fence + 1
    WHERE id = NEW.workspace_id AND lock_owner IS NULL AND state_diverged = 0;
END;

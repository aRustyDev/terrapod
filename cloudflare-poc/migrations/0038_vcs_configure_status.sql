CREATE TRIGGER vcs_configure_status_terminal
AFTER UPDATE OF status ON configure_runs
WHEN NEW.parent_run_id IS NOT NULL AND NEW.status IN ('succeeded', 'failed', 'cancelled') AND NEW.status <> OLD.status
BEGIN
  UPDATE vcs_run_status SET generation = generation + 1, next_attempt = 0 WHERE run_id = NEW.parent_run_id;
END;

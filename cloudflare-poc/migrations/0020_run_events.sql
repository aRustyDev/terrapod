CREATE TABLE run_status_events (
  run_id TEXT NOT NULL REFERENCES managed_runs(id),
  ordinal INTEGER NOT NULL,
  action TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, ordinal)
);

INSERT INTO run_status_events SELECT id, 0, 'queued', created_at FROM managed_runs;
INSERT INTO run_status_events SELECT run_id, CASE WHEN phase = 'plan' THEN 1 ELSE 3 END,
  CASE WHEN phase = 'plan' THEN 'planning' ELSE 'applying' END, claimed_at FROM run_attempts;

CREATE TRIGGER record_run_queued
AFTER INSERT ON managed_runs
BEGIN
  INSERT INTO run_status_events VALUES (NEW.id, 0, 'queued', NEW.created_at);
END;

CREATE TRIGGER record_run_status
AFTER UPDATE OF status ON managed_runs
BEGIN
  INSERT OR IGNORE INTO run_status_events
    SELECT NEW.id, 1, 'planning', NEW.updated_at WHERE NEW.status = 'planning' AND OLD.status <> NEW.status;
  INSERT OR IGNORE INTO run_status_events
    SELECT NEW.id, 2, 'planned', NEW.updated_at WHERE OLD.status = 'planning' AND NEW.status IN ('planned', 'applied');
  INSERT OR IGNORE INTO run_status_events
    SELECT NEW.id, 3, 'applying', NEW.updated_at WHERE NEW.status = 'applying' AND OLD.status <> NEW.status;
  INSERT OR IGNORE INTO run_status_events
    SELECT NEW.id, 4, 'applied', NEW.updated_at WHERE OLD.status = 'applying' AND NEW.status = 'applied';
END;

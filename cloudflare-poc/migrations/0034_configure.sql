CREATE TABLE configure_runs (
 id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), actor TEXT NOT NULL,
 pool TEXT NOT NULL, archive_key TEXT NOT NULL, spec TEXT NOT NULL, deadline_seconds INTEGER NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('queued','running','stopping','succeeded','failed','cancelled')),
 source_run TEXT REFERENCES configure_runs(id), idempotency_key TEXT, created_at INTEGER NOT NULL,
 UNIQUE(actor, source_run, idempotency_key)
);
CREATE TABLE configure_attempts (
 id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES configure_runs(id), fence INTEGER NOT NULL,
 lease_hash TEXT NOT NULL UNIQUE, lease_expires INTEGER NOT NULL, deadline_at INTEGER NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('running','stopping','stopped','completed')), created_at INTEGER NOT NULL,
 targets TEXT, result TEXT
);
CREATE UNIQUE INDEX configure_one_active ON configure_attempts(run_id) WHERE status IN ('running','stopping');
CREATE TABLE configure_artifacts (
 attempt_id TEXT NOT NULL REFERENCES configure_attempts(id), kind TEXT NOT NULL CHECK(kind IN ('log','events','payloads')),
 object_key TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL, PRIMARY KEY(attempt_id,kind)
);
CREATE TRIGGER configure_reserve BEFORE INSERT ON configure_runs BEGIN
 SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM workspaces WHERE id=NEW.workspace_id AND lock_owner IS NULL AND state_diverged=0 AND deleted_at IS NULL) THEN RAISE(ABORT,'workspace unavailable') END;
 UPDATE workspaces SET lock_owner='configure:' || NEW.id, fence=fence+1 WHERE id=NEW.workspace_id;
END;
CREATE TRIGGER configure_attempt_claim BEFORE INSERT ON configure_attempts BEGIN
 SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM configure_runs r JOIN workspaces w ON w.id=r.workspace_id WHERE r.id=NEW.run_id AND r.status='queued' AND w.lock_owner='configure:' || r.id AND w.fence=NEW.fence) THEN RAISE(ABORT,'claim unavailable') END;
 UPDATE configure_runs SET status='running' WHERE id=NEW.run_id;
END;
CREATE TRIGGER configure_release AFTER UPDATE OF status ON configure_runs WHEN NEW.status IN ('succeeded','failed','cancelled') AND OLD.status<>NEW.status BEGIN
 UPDATE workspaces SET lock_owner=NULL,fence=fence+1 WHERE id=NEW.workspace_id AND lock_owner='configure:' || NEW.id;
END;
CREATE TRIGGER configure_complete AFTER UPDATE OF status ON configure_attempts WHEN NEW.status='completed' AND OLD.status='running' BEGIN
 UPDATE configure_runs SET status=CASE json_extract(NEW.result,'$.outcome') WHEN 'success' THEN 'succeeded' ELSE 'failed' END WHERE id=NEW.run_id AND status='running';
END;

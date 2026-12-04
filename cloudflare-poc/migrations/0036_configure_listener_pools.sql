ALTER TABLE configure_runs ADD COLUMN listener_pool_id TEXT REFERENCES listener_pools(id);
ALTER TABLE configure_runs ADD COLUMN listener_id TEXT REFERENCES private_listeners(id);
ALTER TABLE configure_runs ADD COLUMN job_name TEXT;

CREATE INDEX configure_listener_queue ON configure_runs(listener_pool_id, status, created_at);
CREATE INDEX configure_listener_jobs ON configure_runs(listener_id, status, updated_at);

CREATE TABLE configure_listener_pools (
  pool_id TEXT PRIMARY KEY REFERENCES listener_pools(id)
);

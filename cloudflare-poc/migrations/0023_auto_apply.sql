ALTER TABLE managed_runs ADD COLUMN auto_apply INTEGER NOT NULL DEFAULT 0 CHECK (auto_apply IN (0, 1));
ALTER TABLE managed_runs ADD COLUMN actor_token_hash TEXT;
ALTER TABLE managed_runs ADD COLUMN approver_id TEXT;
ALTER TABLE managed_runs ADD COLUMN approver_token_hash TEXT;

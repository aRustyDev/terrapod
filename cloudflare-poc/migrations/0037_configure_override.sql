ALTER TABLE managed_runs ADD COLUMN configure_after_apply INTEGER
  CHECK (configure_after_apply IN (0, 1));

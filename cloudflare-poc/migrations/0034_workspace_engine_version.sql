ALTER TABLE workspaces ADD COLUMN engine_version TEXT NOT NULL DEFAULT 'latest'
  CHECK (engine_version = 'latest' OR execution_mode = 'local');

CREATE TABLE vcs_workspace_bindings (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
  connection_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  repo_url TEXT NOT NULL,
  branch TEXT NOT NULL DEFAULT '',
  prefixes_json TEXT NOT NULL DEFAULT '[]',
  auto_apply INTEGER NOT NULL DEFAULT 0 CHECK (auto_apply IN (0, 1)),
  allow_forks INTEGER NOT NULL DEFAULT 0 CHECK (allow_forks IN (0, 1)),
  revision TEXT NOT NULL,
  poll_after INTEGER NOT NULL DEFAULT 0,
  poll_requested INTEGER NOT NULL DEFAULT 0,
  lease TEXT,
  lease_until INTEGER,
  last_sha TEXT
);
CREATE INDEX vcs_poll_due ON vcs_workspace_bindings(poll_after, workspace_id);
CREATE INDEX vcs_poll_repository ON vcs_workspace_bindings(connection_id, repository);

CREATE TABLE vcs_configurations (
  configuration_id TEXT PRIMARY KEY REFERENCES configuration_versions(id),
  binding_revision TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  branch TEXT NOT NULL
);

CREATE TABLE vcs_run_decisions (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  binding_revision TEXT NOT NULL,
  lane TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  run_id TEXT UNIQUE REFERENCES managed_runs(id),
  PRIMARY KEY (workspace_id, binding_revision, lane, commit_sha)
);
CREATE TABLE vcs_archives (
  id TEXT PRIMARY KEY,
  object_key TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX vcs_archive_expiry ON vcs_archives(expires_at);

CREATE TABLE vcs_run_status (
  run_id TEXT PRIMARY KEY REFERENCES managed_runs(id),
  connection_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  commit_sha TEXT NOT NULL,
  branch TEXT NOT NULL,
  pull_number INTEGER,
  context TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  delivered INTEGER NOT NULL DEFAULT 0,
  next_attempt INTEGER NOT NULL DEFAULT 0,
  lease TEXT,
  lease_until INTEGER
);

CREATE TRIGGER vcs_run_status_changed
AFTER UPDATE OF status ON managed_runs
WHEN NEW.status <> OLD.status
BEGIN
  UPDATE vcs_run_status SET generation = generation + 1, next_attempt = 0 WHERE run_id = NEW.id;
END;

CREATE TABLE vcs_pull_heads (
  connection_id TEXT NOT NULL,
  repository TEXT NOT NULL,
  pull_number INTEGER NOT NULL,
  head_sha TEXT NOT NULL,
  PRIMARY KEY (connection_id, repository, pull_number)
);

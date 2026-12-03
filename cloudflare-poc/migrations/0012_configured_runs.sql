ALTER TABLE workspaces ADD COLUMN working_directory TEXT NOT NULL DEFAULT '';
ALTER TABLE managed_runs ADD COLUMN working_directory TEXT NOT NULL DEFAULT '';
ALTER TABLE managed_runs ADD COLUMN plan_only INTEGER NOT NULL DEFAULT 0 CHECK (plan_only IN (0, 1));
ALTER TABLE managed_runs ADD COLUMN has_changes INTEGER CHECK (has_changes IN (0, 1));
ALTER TABLE managed_runs ADD COLUMN is_destroy INTEGER NOT NULL DEFAULT 0 CHECK (is_destroy IN (0, 1));
ALTER TABLE managed_runs ADD COLUMN refresh_only INTEGER NOT NULL DEFAULT 0 CHECK (refresh_only IN (0, 1));
ALTER TABLE managed_runs ADD COLUMN refresh INTEGER NOT NULL DEFAULT 1 CHECK (refresh IN (0, 1));
ALTER TABLE managed_runs ADD COLUMN targets_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE managed_runs ADD COLUMN replacements_json TEXT NOT NULL DEFAULT '[]';

CREATE TRIGGER configuration_version_immutable
BEFORE UPDATE ON configuration_versions
WHEN OLD.status = 'uploaded' AND (
  NEW.workspace_id IS NOT OLD.workspace_id OR NEW.status IS NOT OLD.status OR
  NEW.object_key IS NOT OLD.object_key OR NEW.size IS NOT OLD.size OR
  NEW.speculative IS NOT OLD.speculative
)
BEGIN
  SELECT RAISE(ABORT, 'uploaded configuration version is immutable');
END;

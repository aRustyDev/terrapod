CREATE TABLE ansible_schedules (
  id TEXT PRIMARY KEY,
  workspace TEXT NOT NULL,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('job-templates', 'workflow-templates')),
  target_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  cron TEXT NOT NULL,
  timezone TEXT NOT NULL,
  answers TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  next_at INTEGER,
  last_at INTEGER,
  archived INTEGER NOT NULL DEFAULT 0,
  blocked TEXT
);
CREATE INDEX ansible_schedules_due ON ansible_schedules(enabled, next_at);
CREATE INDEX ansible_schedules_workspace ON ansible_schedules(workspace, id);
CREATE TABLE ansible_schedule_occurrences (
  schedule_id TEXT NOT NULL REFERENCES ansible_schedules(id),
  occurrence INTEGER NOT NULL,
  launch_id TEXT NOT NULL,
  PRIMARY KEY (schedule_id, occurrence)
);

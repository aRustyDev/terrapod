CREATE TABLE ansible_grants (
  actor TEXT NOT NULL,
  workspace TEXT NOT NULL,
  capability TEXT NOT NULL,
  PRIMARY KEY (actor, workspace, capability)
);
CREATE TABLE ansible_definitions (
  id TEXT PRIMARY KEY,
  workspace TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('job-templates', 'workflow-templates')),
  revision INTEGER NOT NULL,
  attributes TEXT NOT NULL CHECK (json_valid(attributes)),
  archived_at INTEGER
);
CREATE INDEX ansible_definitions_workspace ON ansible_definitions(workspace, kind, id) WHERE archived_at IS NULL;
CREATE TABLE ansible_launches (
  id TEXT PRIMARY KEY,
  workspace TEXT NOT NULL,
  actor TEXT NOT NULL,
  target TEXT NOT NULL REFERENCES ansible_definitions(id),
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  revision INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (json_valid(state)),
  mutation TEXT NOT NULL,
  replay_key TEXT,
  fingerprint TEXT,
  UNIQUE (workspace, actor, replay_key)
);
CREATE INDEX ansible_launches_workspace ON ansible_launches(workspace, created_at DESC, id);
CREATE INDEX ansible_launches_active ON ansible_launches(target, status);
CREATE TABLE ansible_audit (
  id TEXT PRIMARY KEY,
  launch_id TEXT NOT NULL REFERENCES ansible_launches(id),
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE ansible_claims (
  runner TEXT NOT NULL,
  claim TEXT NOT NULL,
  attempt TEXT NOT NULL UNIQUE,
  launch_id TEXT NOT NULL REFERENCES ansible_launches(id),
  node TEXT NOT NULL,
  PRIMARY KEY (runner, claim)
);

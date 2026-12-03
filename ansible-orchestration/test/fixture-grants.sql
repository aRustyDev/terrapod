INSERT OR IGNORE INTO ansible_grants (actor, workspace, capability) VALUES
  ('operator', 'fixture-workspace', 'run:read'),
  ('operator', 'fixture-workspace', 'run:apply'),
  ('operator', 'fixture-workspace', 'run:cancel'),
  ('operator', 'fixture-workspace', 'ansible:manage'),
  ('operator', 'fixture-workspace', 'ansible:approve'),
  ('approver', 'fixture-workspace', 'run:read'),
  ('approver', 'fixture-workspace', 'ansible:approve'),
  ('reader', 'fixture-workspace', 'run:read'),
  ('outsider', 'other-workspace', 'run:read');

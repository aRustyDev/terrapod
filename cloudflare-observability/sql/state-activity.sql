SELECT a.workspace_id, a.id AS audit_id, a.action, a.created_at
FROM audit a
WHERE a.created_at >= unixepoch() - 3600
  AND a.action IN ('state.commit', 'state.recovered', 'state.lock', 'state.unlock', 'state.restore')
ORDER BY a.created_at DESC, a.id
LIMIT 100;

SELECT w.id AS workspace_id, w.latest_version AS state_version_id,
       (
         SELECT r.id
         FROM managed_runs r
         WHERE r.workspace_id = w.id AND r.status = 'state_diverged'
         ORDER BY r.updated_at DESC, r.id
         LIMIT 1
       ) AS latest_diverged_run_id
FROM workspaces w
WHERE w.state_diverged = 1 AND w.deleted_at IS NULL
ORDER BY w.id
LIMIT 100;

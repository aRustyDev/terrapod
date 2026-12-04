SELECT a.workspace_id, a.id AS state_version_id, v.upload_id AS transfer_id,
       a.created_at AS recovered_at,
       CASE WHEN w.latest_version = a.id THEN 1 ELSE 0 END AS is_current_version,
       w.state_diverged
FROM audit a
JOIN state_versions v ON v.id = a.id AND v.workspace_id = a.workspace_id
JOIN workspaces w ON w.id = a.workspace_id
WHERE a.action = 'state.recovered' AND a.created_at >= unixepoch() - 86400
ORDER BY a.created_at DESC, a.id
LIMIT 100;

SELECT r.id AS run_id, r.workspace_id, r.status, r.runner_policy, r.created_at, r.updated_at,
       p.claimed_at AS plan_claimed_at, a.claimed_at AS apply_claimed_at
FROM managed_runs r
LEFT JOIN run_attempts p ON p.run_id = r.id AND p.phase = 'plan'
LEFT JOIN run_attempts a ON a.run_id = r.id AND a.phase = 'apply'
WHERE r.updated_at >= unixepoch() - 3600
ORDER BY r.updated_at DESC, r.id
LIMIT 100;

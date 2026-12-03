SELECT r.id AS run_id, r.workspace_id, a.phase, r.id || ':' || a.phase AS attempt_id,
       CASE a.owner WHEN 'hosted' THEN 'hosted' ELSE 'private' END AS runner_kind,
       a.claimed_at, r.lease_expires, unixepoch() - r.lease_expires AS overdue_seconds
FROM managed_runs r
JOIN run_attempts a
  ON a.run_id = r.id
  AND a.phase = CASE r.status WHEN 'planning' THEN 'plan' ELSE 'apply' END
WHERE r.status IN ('planning', 'applying') AND r.lease_expires <= unixepoch()
ORDER BY r.lease_expires, r.id
LIMIT 100;

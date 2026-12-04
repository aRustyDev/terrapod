SELECT r.id AS run_id, r.workspace_id, a.phase, r.id || ':' || a.phase AS attempt_id,
       a.owner AS listener_id, a.claimed_at, unixepoch() - a.claimed_at AS claim_age_seconds
FROM managed_runs r
JOIN run_attempts a
  ON a.run_id = r.id
  AND a.phase = CASE r.status WHEN 'planning' THEN 'plan' ELSE 'apply' END
WHERE r.status IN ('planning', 'applying') AND a.owner <> 'hosted' AND r.job_name IS NULL
ORDER BY a.claimed_at, r.id
LIMIT 100;

WITH queued AS (
  SELECT id AS run_id, workspace_id, runner_policy,
         CASE status WHEN 'queued' THEN 'plan' ELSE 'apply' END AS phase,
         CASE status WHEN 'queued' THEN created_at ELSE updated_at END AS queued_at
  FROM managed_runs
  WHERE status IN ('queued', 'apply_queued')
)
SELECT run_id, workspace_id, runner_policy, phase, queued_at,
       unixepoch() - queued_at AS queue_age_seconds
FROM queued
ORDER BY queued_at, run_id
LIMIT 100;

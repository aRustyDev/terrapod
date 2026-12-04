WITH expired AS (
  SELECT 'state' AS transfer_kind, t.id AS transfer_id, t.version_id AS resource_id,
         NULL AS phase, t.expires_at
  FROM transfers t
  JOIN state_versions v ON v.id = t.version_id
  WHERE t.expires_at <= unixepoch() AND t.cleaned_at IS NULL AND v.committed_at IS NULL
  UNION ALL
  SELECT 'configuration', t.id, t.configuration_id, NULL, t.expires_at
  FROM configuration_transfers t
  JOIN configuration_versions v ON v.id = t.configuration_id
  WHERE t.expires_at <= unixepoch() AND t.cleaned_at IS NULL AND v.status = 'pending'
  UNION ALL
  SELECT t.kind, t.id, t.run_id, t.phase, t.expires_at
  FROM upstream_artifact_transfers t
  WHERE t.expires_at <= unixepoch() AND t.committed_at IS NULL AND t.checked_at = 0
)
SELECT transfer_kind, transfer_id, resource_id, phase, expires_at,
       unixepoch() - expires_at AS overdue_seconds
FROM expired
ORDER BY expires_at, transfer_id
LIMIT 100;

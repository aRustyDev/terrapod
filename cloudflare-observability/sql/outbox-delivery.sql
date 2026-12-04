SELECT id AS event_id, workspace_id, created_at, delivered_at,
       delivered_at - created_at AS delivery_seconds
FROM outbox
WHERE delivered_at >= unixepoch() - 3600
ORDER BY delivered_at DESC, id
LIMIT 100;

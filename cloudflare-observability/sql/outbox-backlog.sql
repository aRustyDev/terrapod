SELECT
  count(*) AS pending_events,
  min(created_at) AS oldest_created_at,
  unixepoch() - min(created_at) AS oldest_pending_seconds
FROM outbox
WHERE delivered_at IS NULL;

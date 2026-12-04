WITH fresh_listeners AS (
  SELECT n.pool_id, l.id, max(l.capacity - l.active_runs, 0) AS available_slots
  FROM listener_names n
  JOIN private_listeners l ON l.id = n.listener_id
  WHERE l.revoked = 0
    AND l.heartbeat_at BETWEEN unixepoch() - 180 AND unixepoch()
    AND (
      l.expires_at > unixepoch()
      OR EXISTS (
        SELECT 1 FROM listener_certificates c
        WHERE c.listener_id = l.id AND c.expires_at > unixepoch()
      )
    )
)
SELECT p.id AS pool_id, p.name AS pool_name, p.namespace,
       count(l.id) AS fresh_listeners, coalesce(sum(l.available_slots), 0) AS reported_available_slots
FROM listener_pools p
LEFT JOIN fresh_listeners l ON l.pool_id = p.id
GROUP BY p.id, p.name, p.namespace
ORDER BY reported_available_slots, p.id
LIMIT 100;

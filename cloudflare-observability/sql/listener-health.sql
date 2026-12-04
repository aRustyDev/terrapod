SELECT n.pool_id, l.id AS listener_id, l.heartbeat_at,
       unixepoch() - l.heartbeat_at AS heartbeat_age_seconds,
       l.expires_at, l.revoked, l.capacity, l.active_runs
FROM private_listeners l
JOIN listener_names n ON n.listener_id = l.id
ORDER BY l.heartbeat_at, l.id
LIMIT 100;

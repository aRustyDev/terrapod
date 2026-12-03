ALTER TABLE private_listeners ADD COLUMN revoked INTEGER NOT NULL DEFAULT 0;

CREATE TABLE listener_pools (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  namespace TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE listener_join_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  pool_id TEXT NOT NULL REFERENCES listener_pools(id),
  expires_at INTEGER,
  max_uses INTEGER,
  use_count INTEGER NOT NULL DEFAULT 0,
  revoked INTEGER NOT NULL DEFAULT 0,
  last_join TEXT
);

CREATE TABLE listener_names (
  name TEXT PRIMARY KEY,
  pool_id TEXT NOT NULL REFERENCES listener_pools(id),
  listener_id TEXT NOT NULL UNIQUE REFERENCES private_listeners(id)
);

CREATE TABLE listener_certificates (
  fingerprint TEXT PRIMARY KEY,
  listener_id TEXT NOT NULL REFERENCES private_listeners(id),
  public_key TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX listener_certificates_owner ON listener_certificates(listener_id, expires_at);

CREATE TABLE listener_renewal_receipts (
  listener_id TEXT NOT NULL REFERENCES private_listeners(id),
  old_fingerprint TEXT NOT NULL,
  new_fingerprint TEXT NOT NULL,
  context TEXT NOT NULL UNIQUE,
  wrapped_key TEXT NOT NULL,
  encrypted_credentials TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(listener_id, old_fingerprint)
);

CREATE INDEX listener_renewal_receipts_expiry ON listener_renewal_receipts(expires_at);

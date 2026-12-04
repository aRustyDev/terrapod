ALTER TABLE configuration_versions ADD COLUMN encryption_transfer_id TEXT;

CREATE TABLE configuration_transfers (
  id TEXT PRIMARY KEY,
  configuration_id TEXT NOT NULL REFERENCES configuration_versions(id),
  staging_key TEXT NOT NULL UNIQUE,
  wrapped_key TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  cleaned_at INTEGER
);
CREATE INDEX configuration_transfer_cleanup ON configuration_transfers(expires_at) WHERE cleaned_at IS NULL;

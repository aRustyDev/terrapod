CREATE TABLE identity_principals (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  email TEXT,
  UNIQUE(provider, subject)
);

ALTER TABLE state_versions ADD COLUMN identity_token_hash TEXT;

CREATE TABLE identity_grants (
  principal_id TEXT NOT NULL REFERENCES identity_principals(id),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  capability TEXT NOT NULL,
  PRIMARY KEY(principal_id, workspace_id, capability)
);

CREATE TABLE identity_cli_transactions (
  state_hash TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  client_state TEXT NOT NULL,
  challenge TEXT NOT NULL,
  provider TEXT,
  nonce TEXT,
  verifier TEXT,
  saml_request_id TEXT,
  expires_at INTEGER NOT NULL
);

CREATE TABLE identity_cli_codes (
  code_hash TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL REFERENCES identity_principals(id),
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE identity_tokens (
  token_hash TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL REFERENCES identity_principals(id),
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE INDEX identity_tokens_expiry ON identity_tokens(expires_at);

CREATE TABLE identity_saml_assertions (
  provider TEXT NOT NULL,
  assertion_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(provider, assertion_hash)
);

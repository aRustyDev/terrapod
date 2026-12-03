CREATE TABLE registry_upstream_attempts (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  count INTEGER NOT NULL DEFAULT 0
);

INSERT INTO registry_upstream_attempts (id) VALUES (1);

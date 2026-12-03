CREATE TABLE registry_schema (
  version INTEGER PRIMARY KEY CHECK (version > 0)
);

INSERT INTO registry_schema VALUES (1);

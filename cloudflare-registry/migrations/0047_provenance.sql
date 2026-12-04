CREATE TABLE IF NOT EXISTS package_provenance (
  object_key TEXT PRIMARY KEY, ecosystem TEXT NOT NULL, name TEXT NOT NULL, version TEXT NOT NULL,
  status TEXT NOT NULL, predicate TEXT, mechanism TEXT, checked_at TEXT NOT NULL
);

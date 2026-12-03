CREATE TABLE IF NOT EXISTS registry_modules (
  id TEXT PRIMARY KEY, namespace TEXT NOT NULL, name TEXT NOT NULL, provider TEXT NOT NULL,
  owner TEXT NOT NULL, labels TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL,
  UNIQUE(namespace, name, provider)
);
CREATE TABLE IF NOT EXISTS registry_module_versions (
  id TEXT PRIMARY KEY, module_id TEXT NOT NULL REFERENCES registry_modules(id), version TEXT NOT NULL,
  object_key TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL, created_at TEXT NOT NULL,
  UNIQUE(module_id, version)
);

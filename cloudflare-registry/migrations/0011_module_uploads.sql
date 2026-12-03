CREATE TABLE IF NOT EXISTS registry_module_uploads (
  id TEXT PRIMARY KEY, module_id TEXT NOT NULL REFERENCES registry_modules(id), version TEXT NOT NULL,
  expires INTEGER NOT NULL, created_at TEXT NOT NULL, UNIQUE(module_id, version)
);

CREATE TABLE registry_providers (name TEXT PRIMARY KEY, owner TEXT NOT NULL, labels TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE registry_gpg_keys (id TEXT PRIMARY KEY, key_id TEXT NOT NULL UNIQUE, armor TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE registry_provider_versions (name TEXT NOT NULL, version TEXT NOT NULL, manifest TEXT NOT NULL, signature TEXT, key_id TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(name, version));
CREATE TABLE registry_provider_platforms (name TEXT NOT NULL, version TEXT NOT NULL, os TEXT NOT NULL, arch TEXT NOT NULL, filename TEXT NOT NULL, sha256 TEXT NOT NULL, object_key TEXT NOT NULL, PRIMARY KEY(name, version, os, arch));

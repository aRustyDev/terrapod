CREATE TABLE binary_upstream_versions (tool TEXT NOT NULL, version TEXT NOT NULL, manifest TEXT NOT NULL, signature BLOB NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(tool, version));
CREATE TABLE binary_upstream_platforms (tool TEXT NOT NULL, version TEXT NOT NULL, os TEXT NOT NULL, arch TEXT NOT NULL, sha256 TEXT NOT NULL, object_key TEXT NOT NULL, PRIMARY KEY(tool, version, os, arch));

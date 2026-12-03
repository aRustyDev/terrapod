CREATE TABLE IF NOT EXISTS oci_repositories (name TEXT PRIMARY KEY, owner TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS oci_uploads (id TEXT PRIMARY KEY, repository TEXT NOT NULL, owner TEXT NOT NULL, offset INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'open', lease TEXT, leased_at INTEGER, digest TEXT, blob_key TEXT, size INTEGER);
CREATE TABLE IF NOT EXISTS oci_chunks (upload_id TEXT NOT NULL, offset INTEGER NOT NULL, size INTEGER NOT NULL, object_key TEXT NOT NULL, PRIMARY KEY (upload_id, offset));
CREATE TABLE IF NOT EXISTS oci_blobs (repository TEXT NOT NULL, digest TEXT NOT NULL, object_key TEXT NOT NULL, size INTEGER NOT NULL, PRIMARY KEY (repository, digest));
CREATE TABLE IF NOT EXISTS oci_manifests (repository TEXT NOT NULL, digest TEXT NOT NULL, object_key TEXT NOT NULL, size INTEGER NOT NULL, media_type TEXT NOT NULL, subject TEXT, artifact_type TEXT, annotations TEXT, PRIMARY KEY (repository, digest));
CREATE TABLE IF NOT EXISTS oci_tags (repository TEXT NOT NULL, tag TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY (repository, tag));
CREATE INDEX IF NOT EXISTS oci_referrers ON oci_manifests(repository, subject);

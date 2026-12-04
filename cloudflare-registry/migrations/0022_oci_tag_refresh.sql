CREATE TABLE IF NOT EXISTS oci_mirror_tag_refreshes (repository TEXT NOT NULL, tag TEXT NOT NULL, token TEXT NOT NULL, PRIMARY KEY(repository,tag));

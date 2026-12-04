CREATE TABLE oci_mirror_manifest_coverage (
  repository TEXT NOT NULL,
  digest TEXT NOT NULL,
  root_digest TEXT NOT NULL,
  PRIMARY KEY(repository, digest, root_digest)
);

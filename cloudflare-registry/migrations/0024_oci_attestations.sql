CREATE TABLE oci_mirror_attestations (
  repository TEXT NOT NULL,
  digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('not-configured','none-published','upstream-publisher')),
  identity TEXT,
  issuer TEXT,
  predicate TEXT,
  PRIMARY KEY(repository,digest)
);

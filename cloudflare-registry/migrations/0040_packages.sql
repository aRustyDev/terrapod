CREATE TABLE IF NOT EXISTS package_indexes (
  ecosystem TEXT NOT NULL, name TEXT NOT NULL, document TEXT NOT NULL,
  PRIMARY KEY (ecosystem, name)
);
CREATE TABLE IF NOT EXISTS package_files (
  ecosystem TEXT NOT NULL, name TEXT NOT NULL, filename TEXT NOT NULL,
  object_key TEXT NOT NULL, digest TEXT NOT NULL,
  PRIMARY KEY (ecosystem, name, filename)
);

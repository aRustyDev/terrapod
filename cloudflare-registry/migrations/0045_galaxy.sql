CREATE TABLE galaxy_documents (namespace TEXT NOT NULL, name TEXT NOT NULL, document TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(namespace,name,document));
CREATE TABLE galaxy_archives (namespace TEXT NOT NULL, name TEXT NOT NULL, version TEXT NOT NULL, sha256 TEXT NOT NULL, object_key TEXT NOT NULL, PRIMARY KEY(namespace,name,version));

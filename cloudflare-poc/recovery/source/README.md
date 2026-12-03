# Pinned source inventory and synthetic export

`inventory.json` inventories declarations in the beta.7 source at commit
`9f90abaad84d50556ee3bcd705eb9569439b5f35`. Regenerate with Python 3.14:

```
python3.14 inventory.py /path/to/pinned/source > inventory.json
```

The generator inventories model and config declarations, object-key builders and
blob-class definitions statically. It does not inspect a deployment, inherited
configuration, runtime environment values, migration-only schema, or actual
objects. Source archives do not contain Git metadata; independently verify the
archive's provenance before treating a regenerated inventory as authoritative.
Every table and blob class outside the state/configuration subset is deferred.
Identity and cryptographic material must remain under operator custody; no
credentials are included. GCP is excluded; Pulumi and Terragrunt are deferred.

`export_synthetic.py fixture.json new-private-directory` is a reproducible
contract demonstration, **not a production exporter**. It accepts only a
fixture marked `synthetic: true`; fixture objects are UTF-8 strings indexed by
actual source key. It creates a new 0700 directory with 0600 plaintext objects,
content-addressed by SHA-256, and a manifest. Keep bundles outside Git and
protect handoffs with an encrypted archive. This script does not read databases,
decrypt blobs, create encrypted archives, or establish a consistent checkpoint.
A production export requires a quiesced, consistent database/object snapshot,
decryption, complete object verification, and independent checkpoint evidence.

Source state uses the highest serial as current. Beta.7 has no persisted state
commit/deletion times or fencing counter: this demonstration uses created_at as
committedAt, null deletedAt and zero fence, which must not be treated as recovered
historical facts. It maps lock_id to lockOwner; locked_by is a separate source
field. The checkpoint is supplied by the fixture and must be independently
verified; receipt timestamps in milliseconds are outside this adapter. Row times
are timezone-aware whole-second ISO strings converted to integer UTC seconds;
numeric timestamps and fractional seconds are rejected rather than guessing units.
Only uploaded configuration versions are included. Missing object bytes and
mismatched nonempty state digests fail the export.

For a disposable, quiesced local PostgreSQL beta.7 fixture and plaintext
filesystem store, `extract_fixture.py` reads the three actual source tables in
one read-only repeatable-read transaction and copies raw bytes from the store:

```
python3.14 extract_fixture.py --socket-dir /absolute/path/to/socket-dir \
  --database fixture --store /absolute/path/to/store --bundle /private/tmp/bundle \
  --sequence 1 --committed-at 1767225600 --fixture-quiesced
```

It requires local `psql` and local Unix-socket PostgreSQL; normal PostgreSQL
local authentication applies. The flag is an operator attestation, not an
independent quiescence or encryption check. The checkpoint is provided by the
operator and is not derived from the transaction. Writes must remain stopped
through the object copy, which occurs after the transaction. Timestamp fractions
are truncated to whole UTC seconds. The tool does not back up PostgreSQL, decrypt
objects, or verify the correctness of a production source.

For an integration check against a disposable empty PostgreSQL container, run
`python3.14 check_postgres_fixture.py CONTAINER`. The check creates tables and
rows in that container's `postgres` database, so never point it at a real database.
It exercises the actual SQL and verifies two state versions and a binary config
archive. The fixture uses only the columns and types the extractor reads from
the pinned models; it is not a full Alembic-created beta.7 schema.

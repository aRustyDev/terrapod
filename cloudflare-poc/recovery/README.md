# Isolated recovery fixtures

Recovery uses TerraPod beta.7 at `9f90abaad84d50556ee3bcd705eb9569439b5f35` as the upstream contract. Use fresh resources and independent fixture credentials. The target baseline contains Cloudflare PoC migrations through 0033.

The scoped importer reads `manifest.json` and `objects/<sha256>` in a protected directory. The manifest contains schema version 1, the upstream commit, a checkpoint with sequence and UTC commit time, and workspaces with their identifiers, history, and configuration versions. Database timestamps use epoch seconds. Keep bundle bytes and key material out of source control.

The observer uses epoch milliseconds and an append-only JSON Lines journal outside both fixtures. Record only operation identifiers, sequences, timestamps, evidence digests, and outcome. Persist the checkpoint available when source data becomes inaccessible. Measure against a 15-minute RPO and a 60-minute RTO.

## Run the fixture

From `cloudflare-poc`, use the locked dependencies and run the recovery test suites.

```sh
node --test recovery/import.test.mjs recovery/hosted/*.test.mjs test/recovery-workstream.test.mjs
TP_TOFU_BIN="$(command -v tofu)" node --test test/recovery-runtime.test.mjs
```

See the [source fixture guide](source/README.md), the [hosted fixture guide](hosted/README.md), and the [recovery measurements and production integration notes](evidence/2026-12-03.md).

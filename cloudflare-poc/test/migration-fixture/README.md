# Pinned migration smoke test

From `cloudflare-poc`, run with Node and installed dependencies:

```sh
PROBE_DIR=$(mktemp -d) MIGRATOR_BIN=/absolute/path/to/terrapod-migrate node test/migration-fixture/probe.mjs
```

The source and the workspace preview target are disposable loopback fixtures. The probe checks the pinned CLI lifecycle for a local TFE workspace with no state or auxiliary objects, authenticated empty variable-list reads, and preservation of an unrelated workspace. State, nonempty variables, VCS, tags, agent pools, and remote execution need separate qualification. The fixture records its output in `PROBE_DIR/results.json`.

# Pinned migration smoke test

From `cloudflare-poc`, run with Node and installed dependencies:

```sh
PROBE_DIR=$(mktemp -d) MIGRATOR_BIN=/absolute/path/to/terrapod-migrate node test/migration-fixture/probe.mjs
```

The source and target are disposable loopback fixtures. This tests a local TFE workspace with no state or auxiliary objects; it asserts the CLI lifecycle and preserves an unrelated target workspace. It does not qualify state, variables, VCS, tags, agent pools, or remote execution. The fixture records its output in `PROBE_DIR/results.json`.

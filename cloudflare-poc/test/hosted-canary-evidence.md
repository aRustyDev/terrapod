# Hosted configure evidence

Set `TP_CONFIGURE_CANARY_FILE` to a nonexistent path in a private temporary directory before running `hosted-configure.mjs`. On success it writes the synthetic canaries with mode 0600 using exclusive creation. The fixture receipt contains only metadata. The replacement check uses a new run on the same workspace: canceled and expired configure runs are terminal and cannot be reclaimed as a new attempt of the same run.

Capture the actual Cloudflare logs for the fixture workers and time window, and a D1 dump or audit export for the fixture database, into separate owner-only files. Do not include unrelated workloads. The scanner does not retrieve evidence and cannot verify its scope or completeness. Run:

```sh
node cloudflare-poc/test/scan-hosted-canaries.mjs "$TP_CONFIGURE_CANARY_FILE" "$SCOPED_LOG_FILE" "$D1_EVIDENCE_FILE"
```

The scanner requires owner-owned regular files with no group or other access, rejects empty evidence and emits only byte counts and the number of distinct canaries found per input. A passing scan covers literal synthetic canary bytes only, not encodings or other secrets. Delete the private files after verification; do not upload them or include them in public logs or artifacts.

## Optional same-run replacement qualification

Configure has no production API for replacing an active attempt. For a disposable fixture database only, set `TP_CONFIGURE_REPLACE_CAS_COMMAND` to an executable that accepts one path to a mode-0600 JSON file containing a parameterized D1 query (`sql` and `params`). It must execute that one query against the fixture D1 database, return only JSON `{ "rows": [{ "id": "..." }] }` on stdout, and never log its input. The query compares the old token hash, active status, private execution, workspace, live lease and workspace lock/fence before changing the hash and nonce; it preserves the expiry. The harness creates the workspace, run and both synthetic tokens. A zero-row update fails the test. This is a qualification-only direct database write; the control Worker remains the sole normal writer. The old and new tokens are exercised against the same run while the new lease is active, and only the new token requests a secret. No remote command is supplied or run by the harness unless explicitly configured.

Use `verify-hosted-audit.py prepare RECEIPT QUERIES` to generate the scoped parameterized audit queries, execute them separately against the fixture database, then use `verify-hosted-audit.py verify RECEIPT RESULTS`. The receipt verifier checks that the same-run replacement has exactly one delivery bound to the final attempt nonce and fence, canceled and expired runs have none, locks are released, and no managed runs or state versions exist. The scanner and audit checks are complementary.

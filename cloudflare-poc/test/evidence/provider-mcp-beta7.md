# Local beta.7 provider and MCP probe

The isolated fixture at commit `d7969ee81ff113d92ac90fe50348beb67939b094` was tested with binaries built from the pinned upstream tag `v2.0.0-beta.7` (commit `9f90abaad84d50556ee3bcd705eb9569439b5f35`). OpenTofu 1.12.4 used a local development override and a temporary home and independent create and import state directories. All tokens and workspaces were generated locally and removed with the fixture.

| Probe | Result |
| --- | --- |
| MCP stdio initialize and tools/list | Pass; workspace list, create and get present |
| MCP create, filtered list and get | Pass |
| MCP scoped identity read and create denial | Pass |
| Provider workspace schema | Pass |
| Provider workspace apply | Fail: API returned 422, unsupported workspace attribute |
| Provider import of pre-created workspace | Fail: refresh returned `Failed to read remote_state_consumers: resource not found` |
| Provider refresh-only, update and destroy | Not attempted: import did not produce managed state |

The provider's minimal create request contained attribute names `ansible-collections`, `execution-backend`, `execution-mode`, `name`, `resource-cpu`, and `resource-memory`. The fixture supports only a subset; the four additional attribute names are rejected. No attribute values, tokens, workspace IDs or fixture addresses are recorded here. This is evidence of a compatibility gap, not a passing provider lifecycle.

Tested binary SHA-256 (Darwin arm64):

- Provider: `754a535a8f080b6b441624c020393b856acb8deb23efff4b28a87adf1fb8596e`
- MCP: `11524a37e91ef3df7215d47d926b6919c7005dbe2fb9f86ccfbea240fe668ff8`

From `cloudflare-poc`, with dependencies installed and loopback listeners permitted:

```sh
TP_CLIENT_BIN_DIR=/path/to/pinned-binaries \
TP_TOFU_BIN=/path/to/tofu \
node --test --test-name-pattern='pinned provider and MCP workflow' test/control.test.mjs
```

The opt-in test prints redacted observations as `CLIENT_PROBE_RESULT`; it asserts the MCP catalog, structured create/list/get responses and denial, and the provider schema. Provider operations are classified as passed, a known compatibility failure, unexpected failure, or not attempted; their raw output is not printed. A successful process exit is not a provider compatibility verdict.

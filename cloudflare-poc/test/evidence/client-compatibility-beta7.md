# TerraPod beta.7 client compatibility

Reference `v2.0.0-beta.7` at `9f90abaad84d50556ee3bcd705eb9569439b5f35`. Hosted candidate `a0f5192` on `codex/client-compat-beta7`. Local receipts record their own base revisions. The current operational PoC was inspected independently and fingerprinted as `sha256:51c1fde5cc1adf01fa70ab3ad9dc082d7379c1c85dc4940f191fa416ea7fa359`. Delivery uses the published fixture baseline and conformance harness with the client compatibility changes on the isolated branch. [Pinned release](https://github.com/mattrobinsonsre/terrapod/releases/tag/v2.0.0-beta.7)

| Case | Pinned interface | Implemented | Local | Hosted | Difference or blocker |
| --- | --- | --- | --- | --- | --- |
| sdk.discovery | `GET /.well-known/terraform.json`, release `VersionCheck` | `terrapod-version` opt-in | Pass | Pass | Set `TP_FIXTURE_CLIENT_COMPAT=true` in the fixture. |
| sdk.workspace | `GET/POST /api/v1/workspaces`, `GET/PATCH/DELETE /api/v1/workspaces/{id}`, `GET /api/v1/workspaces/{name}` | Native workspace CRUD, search and pagination, Terraform engine | Pass with stock SDK and scoped denial | Pass with stock SDK and invalid-token denial | Supports name, Terraform engine, execution mode, working directory and pool assignment. Other fields and relationships return 422. |
| sdk.read-denial | Native workspace lookup for identity with a non-read grant | Names concealed | By-name 404 passed | Pending | Shared by-ID handler returns 403. The pin conceals both. |
| provider.schema | OpenTofu provider schema | Release binary | Pass | Pending | Catalog has 36 resources and 16 data sources. |
| provider.create | `POST /api/v1/workspaces` | Supported SDK fields | Fail 422 | Pending | The minimal provider request includes `ansible-collections`, `execution-backend`, `resource-cpu`, and `resource-memory`. [Issue #78](https://github.com/aRustyDev/terrapod/issues/78) |
| provider.refresh | Import precreated workspace, `GET /api/v1/workspaces/{id}/remote-state-consumers` | Missing route | Fail 404 | Pending | Refresh, update, data-source reads and destroy remain unqualified. [Issue #78](https://github.com/aRustyDev/terrapod/issues/78) |
| mcp.workspace | Pinned stdio initialize, tool catalog, and structured create/list/get calls | Workspace SDK routes | Pass including denied read/create | Pending | Catalog has 106 tools. Target behavior exercised on the named workspace tools. |
| migrate.tfe | Synthetic TFE source, `POST /api/v1/workspaces` | Explicit rejection of unsupported fields | Preview passed. Apply and rerun failed 422. Verify failed. Rollback preview listed zero deletions. | Pending | Target workspace remained absent. The source fixture omitted state and auxiliary resources. [Issue #79](https://github.com/aRustyDev/terrapod/issues/79) |
| migrate.atlantis | `POST /api/v2/workspaces/{id}/state-versions` then authenticated `PUT /api/v2/state-versions/{id}/content` | Existing D1 fence requires a lock | Preview passed. Apply and rerun failed 409. Metadata verify exited 0 while current state remained 404. Rollback preview listed zero deletions. | Blocked | Requires a reviewed fenced import path and isolated transfer ingress. [Issue #79](https://github.com/aRustyDev/terrapod/issues/79) |
| publish.module | Private module archive upload | Registry absent from candidate | Fail 404 after archive packing | Pending registry integration | Registry work has its own branch. [Module PR #14](https://github.com/aRustyDev/terrapod/pull/14) |
| publish.provider | Signed binary and `SHA256SUMS` publication | Registry absent from candidate | Fail 404 on sums upload with disposable signing key | Pending registry integration | [Provider registry PR #31](https://github.com/aRustyDev/terrapod/pull/31) |
| cli.local-state | Init, local apply, state list/pull/push | Present | Both CLIs passed | Pending in this candidate | Independent workspaces and state assertions. |
| cli.outputs | `GET /api/tfe/v2/workspaces/{id}/current-state-version-outputs`, `GET /api/tfe/v2/state-version-outputs/{id}` | Missing routes | Both fail `output -json` | Pending | Verify collection and access-controlled sensitive values. [Issue #69](https://github.com/aRustyDev/terrapod/issues/69) |
| cli.remote | Speculative plan, auto-approved apply, interactive approval, saved-plan apply | Present | Both passed with matching local runner binaries | Blocked on dedicated ingress | Historical OpenTofu hosted results apply to their own candidate. |
| cli.additional | Stock login, import, lock/force-unlock, hosted Linux pools and 256 MiB transfer | Mixed | Stock login, import and lock command qualification pending | Runner and transfer checks blocked | HTTPS preview exposes workspace metadata only. |

## Terraform certification

**Terraform 1.15.6 remains uncertified.** It and OpenTofu 1.12.4 passed the four paired local and remote tests on the same candidate with their matching runner binaries. Both failed state-output qualification. Hosted Linux Terraform, stock login, import and force-unlock require separate evidence. Terraform certification is independent of the OpenTofu-first MVP. [Paired CLI receipt](../cli-contract-receipt.md)

## Integration notes

- Hosted `/readyz` and beta.7 SDK discovery, create, by-name lookup, filtered list, rename, denied read, delete and post-delete denial passed over dedicated HTTPS. The preview binds its own D1, private R2 buckets, queues and key broker. State transfers and Linux jobs are outside the preview surface.
- The only Pro zone has an occupied Worker-origin Spectrum slot. The other active zones have Free plans. Dedicated transfer tests need an eligible free slot. [Spectrum requirements](https://developers.cloudflare.com/spectrum/how-to/route-tcp-traffic-to-a-worker/)
- Review native aliases, field validation and identity response codes before bringing these changes into the primary PoC. Keep fixture discovery opt-in. Full migration needs a reviewed state-write admission change. Publishing needs its registry integration. The workspace changes require no new D1 migration.
- The [pinned client inventory](client-inventory-beta7.json) lists native Go SDK methods, provider schema names, MCP tool names and CLI commands. Matrix checks cover the explicitly listed operations.

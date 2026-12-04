# Configure integration

## Phase 1 controller

Apply the additive configure migrations to the isolated review database. The dedicated staging fixture has its own entrypoint. In the Phase 1 Worker, enable the routes with `CONFIGURE_ENABLED=true`, an explicit `CONFIGURE_POOL_ID`, and a fresh `CONFIGURE_POOL_TOKEN`. Keep the D1 writer and existing workspaces under the controller's existing authorization. Configure credentials and callbacks have a distinct lease scope from plan and apply. Drain active Configure attempts before disabling the opt-in so their workflows and commit statuses can settle.

- `POST /api/v1/workspaces/{workspace}/configure-runs` admits standalone configure against an uploaded configuration version using `run:apply`.
- Beta.7 clients can send `is-configure: true` to native `POST /api/v1/runs` with the workspace relationship. The controller resolves the workspace recipe, pins the requested or latest uploaded configuration version, and applies the optional playbook and limit within the hard limit.
- `PUT /api/v1/workspaces/{workspace}/configure-after-apply` configures a workspace default. As part of configured-run creation, the nullable `configure-after-apply` option inherits the default or explicitly enables or disables it.
- Apply completion verifies the committed or unchanged state proof and transfers the workspace lock to configure in D1. It pins the same configuration version and records the declared inventory at the handoff. The native view reports configure independently. The TFE apply log remains open through configure.
- Derived static configures narrow to changed hosts when their pinned inputs and the full extracted source match the latest successful snapshot. Missing or changed inputs, group nesting changes, partial or dynamic inventory, a failed predecessor, and an empty difference use the full limited host set.
- `GET /api/v1/runs/{run}/configure` and the configure ID link provide status and a signed log. `host-results` reports recap and outstanding hosts. Host events provide bounded failure summaries to `run:read` and raw JSONL and payloads to `state:read`.
- `POST /api/v1/runs/{run}/actions/retry` with `only-outstanding-hosts: true` creates a configure-only retry keyed by actor, source and optional `Idempotency-Key`. The new attempt inherits exact host identities. A cancelled or expired active attempt holds its lock until the pool acknowledges termination.

The upstream beta.7 listener adapter can map declare, claim and stop to the native attempts and pass the pinned configure spec to its execution-environment sidecar. Verify certificate identity, lease renewals, callback result conversion and stop confirmation when building that adapter.

## SOPS exchange

The runner assignment carries credential version references. Bind each fetch to workspace, configure phase, attempt, owner, fence and unexpired lease. The broker returns the selected versions only to the supervisor and records a value-free audit event. Materialize bytes in owner-only files for the execution process. Keep evaluated values out of D1 receipts, artifact manifests, logs and workflow inputs. The SSH smoke fixture supplies its own generated key and known-hosts file. Production credential delivery remains with the SOPS increment.

## Workflow exchange

A workflow node calls standalone configure using its pinned project archive, playbook, inventory, image digest, pool and credential references. Use the workflow launch and node IDs as the request idempotency key. The adapter must durably map that key to one configure ID across retries and send cancellation to that run. On restart, read the original configure status and its artifact receipts. Branch on the terminal status, while preserving the original workspace and phase authorization. The orchestration implementation owns the node lifecycle and mapping.

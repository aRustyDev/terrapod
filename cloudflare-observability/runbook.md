# Cloudflare incident runbook

Start with the exact control, compute, Queue and control D1 identifiers for the affected environment. Note the incident interval and the public request ID, run phase, transfer ID or state version ID available to the operator. Run the [saved SQL statements and Query Builder filters](README.md) over that scope.

## Control errors or latency

1. Compare the control service’s invocation status, response latency and outcomes with an external probe. If the request has a response ID, find request.complete by request_id and inspect operation, status and duration_ms.
2. For 5xx results or rising latency, inspect associated binding spans for D1, R2, Queue and DO failures. A compatibility-proxy event may carry upstream_request_id for the control Worker lookup.
3. Confirm that the probe succeeds and that errors and latency return to their recent range.

## State queue or runner backlog

1. Run [outbox backlog](sql/outbox-backlog.sql) and compare oldest pending age with the Queue’s oldest unacknowledged message. Rising D1 age alongside an empty Queue points toward relay publication. Rising Queue age or retries points toward consumption or downstream state-event delivery.
2. Inspect outbox enqueue, consume and DO outcomes. Check D1 delivery for the state-version ID before considering any replay. A duplicate or stale DO delivery can be acknowledged without advancing the serial. A queued copy is not a durable delivery receipt.
3. For planning or applying delays, use [run queue](sql/run-queue.sql) and identify the phase and runner policy. Check hosted dispatch and Container startup or the eligible private listener and Job. State Queue backlog cannot establish runner wait.
4. Confirm the oldest affected run was claimed or reached its expected terminal state and D1 outbox rows have drained.

## Gateway readiness or transfer failure

1. Correlate the failing response ID through gateway.control_step and gateway.transfer_step, then use transfer_id after reservation. Find the failing operation and status. Confirm whether the failure occurred before the reservation, during validation or staging, or during commit.
2. Check the configured gateway’s process health and dependency readiness separately. The gateway’s /healthz confirms process reachability. When the selected ingress exposes /readyz, that route checks the gateway can reach the authenticated control readiness handler and that the staging R2 head operation completes. Check compute and gateway Container startup events when cold starts precede the failure.
3. Check the control transfer receipt and [expired transfers](sql/expired-transfers.sql) before taking further action. Reconcile the state version or configuration status before repeating a request whose result is ambiguous. Preserve the current state if a rejected write was stale.
4. Confirm a known safe transfer completes and its authoritative receipt is visible. Check the transfer ID against its accepted state version or artifact through the existing authorized interface.

## Stale runs and private listeners

1. Inspect [stale leases](sql/stale-leases.sql), [run history](sql/run-history.sql), and Worker scheduled invocation outcomes. The stale lease query shows only still-active rows whose deadlines passed. A missing row after a scheduler tick can mean it already reconciled.
2. For a private pool check [pool readiness](sql/pool-readiness.sql) for reported free slots, then inspect [listener health](sql/listener-health.sql) and [private prelaunch](sql/private-prelaunch.sql). Verify the exact Kubernetes Job and its lifecycle against run_id and phase. Keep listener heartbeat age, credential expiry, and last reported capacity distinct.
3. A plan failure and an apply divergence require different operator actions. For any apply interruption check the actual state version before retrying provider work. Cancellation or Job exit alone cannot establish that the state write failed.
4. Compare the observed result with the durable run history. Use the divergence procedure when the workspace requires recovery.

## Divergence and recovery

1. Identify the workspace and last committed version using [diverged workspaces](sql/diverged-workspaces.sql), the existing state history interface and the run record. Confirm the workspace is fenced against further normal writes.
2. Reconcile the provider-side results and review the intended replacement state through the existing operator recovery workflow. Supply the expected current version to preserve the state precondition.
3. Confirm the new state is current and the fence cleared. Check [recovery audit](sql/recovery-audit.sql) for the matching state version and transfer ID and verify that the previously committed version remains in history.
4. Confirm the relevant durable records directly if logging is unavailable. Keep screenshots, query output and evidence to validated IDs, status codes, timings and test assertions.

## Isolated qualification

Use distinct Worker, Container, D1, R2 and Queue resource names and a disposable private-runner namespace or cluster. On a fixture profile with the bound HTTP transfer path, exercise the transfer through that path and do not retarget shared ingress. Use synthetic state and configuration. Verify a successful hosted run and state notification, private attempt correlation, a failed transfer, and a stale apply followed by reviewed recovery. Include a normal state commit with telemetry disabled and confirm the durable audit and outbox rows. Search both application and platform-generated telemetry for synthetic credential or payload canaries before recording sanitized evidence. Distinguish a fixture-seeded stale lease from an actual interruption of a live runner.

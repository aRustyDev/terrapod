# TerraPod on Cloudflare observability

Use Workers Observability to diagnose requests and follow work across components. Use D1 to establish the current run, lease, workspace state, or audit record. The state outbox delivers state-commit notifications. Hosted run dispatch uses a Worker service binding, while private listeners claim eligible runs through the control API.

See the [monitoring coverage map](monitoring-map.md) for the pinned dashboard and alert inventory and the [runbook](runbook.md) for incident triage.

## Sources and correlation

| Field | Where to use it |
| --- | --- |
| request_id | Follow one HTTP operation through the control Worker, compute Worker or transfer gateway where it propagates across trusted hops. Find it in the X-Terrapod-Request-ID response header. |
| upstream_request_id | Join a gateway compatibility-proxy event to the request ID independently assigned by the control Worker. |
| run_id, phase, attempt_id | Join control, hosted runner and private job observations. attempt_id is run_id plus a colon and plan or apply, corresponding to the durable run/phase receipt. A Container lifecycle event alone says nothing about the outcome of that phase. |
| transfer_id | Follow a reserved state, configuration or artifact transfer across gateway stages and control receipts. A failure before reservation may have only a request ID. |
| event_id | The state-version ID is also the D1 outbox ID. Use it to join outbox records with the state commit or recovery audit row. A Queue message ID describes one publication. |

Workers and Durable Object events appear under their Worker service names. Start with the exact control or compute service in the environment and use a short time window. Container stdout and stderr can be inspected from the compute service or the Container’s logs. If the Container JSON is shown under a message field, search by the event and ID and inspect the parsed line. Use the private listener’s and Job’s Kubernetes logs for events emitted there. Filter by the fixture namespace and exact Job when validating a private run. [Cloudflare Query Builder](https://developers.cloudflare.com/workers/observability/query-builder/) · [Cloudflare Container logs](https://developers.cloudflare.com/containers/faq/)

## Query Builder

Use the filters in the Logs view and the groupings in the chart or summary. Select both exact Worker service names when following a cross-service operation. Replace sample values with IDs from an authorized request or fixture.

| View | Filters | Group or calculate |
| --- | --- | --- |
| Control request errors and latency | event equals request.complete. To inspect failures, filter status greater than or equal to 500. | Count by status and operation. Use P95 or P99 of duration_ms and compare with recent traffic. |
| Follow one request | request_id equals the returned ID. Check upstream_request_id on a compatibility-proxy event and pivot to that Worker request ID. | List chronologically. |
| Gateway control and transfer failures | event is gateway.control_step or gateway.transfer_step, outcome equals failure. | Count by operation and status. Filter transfer_id when a reservation exists. |
| Worker state transfer status | event equals request.complete, operation is transfer.start, transfer.stage or transfer.commit. | Count by operation and status. Filter by transfer_id for an existing reservation or by request_id for a single request. For configuration or artifacts, start with gateway operations. |
| Outbox publication lag | event equals outbox.enqueue. | P95 or max of d1_delay_ms, from durable outbox creation to publication. |
| Outbox delivery lag and retries | event equals outbox.consume. | P95 or max of queue_delay_ms for rows that have it, and count by outcome. Use the queue’s native backlog and retry metrics for queue-wide coverage. |
| Durable Object delivery | event equals outbox.apply. | Count by outcome. A duplicate or stale delivery can be acknowledged without changing the latest event. |
| Follow one state event | event_id equals the state version ID. | List outbox.enqueue, outbox.consume and outbox.apply chronologically. Compare with the D1 delivery receipt. |
| Hosted and private claims | event equals runner.claim and outcome equals claimed. | Count by owner and phase. Filter by attempt_id to correlate other Worker and Container events or the private Job. |
| Hosted dispatch and runner callbacks | event is runner.dispatch or runner.control. | Count by status and operation where present. On the Container, runner.control records the request ID returned by control. |
| Stale lease reconciliation | event equals runner.expired. | Sum count for recorded expirations. The stale-leases SQL lists currently overdue attempts. |
| One run phase | attempt_id equals the run ID plus :plan or :apply. | List chronologically and compare with the durable run and attempt receipt. |

The [native Queue metrics](https://developers.cloudflare.com/queues/observability/metrics/) provide oldest unacknowledged message age, backlog, lag, retries and dead-letter outcomes. D1 outbox age, Queue delivery age and run phase queue age describe different intervals. Query the D1 outbox when the queue looks clear but expected notifications are missing.

## D1 operator queries

These SELECT statements run against the control database. They return identifiers, statuses and timestamps. Run the individual file in the D1 console or pass it to the Cloudflare CLI. For example, from the repository root, set TERRAPOD_CONTROL_DATABASE_ID to the intended database ID and run:

~~~sh
cf d1 raw "$TERRAPOD_CONTROL_DATABASE_ID" --sql "$(cat cloudflare-observability/sql/outbox-backlog.sql)"
~~~

| Query | What it establishes |
| --- | --- |
| [Outbox backlog](sql/outbox-backlog.sql) | Pending D1 events and age of the oldest. A null age with zero events is an empty outbox. |
| [Recent outbox delivery](sql/outbox-delivery.sql) | Recent durable delivery receipts and total time from state commit to receipt. |
| [Run queue](sql/run-queue.sql) | Current plan and apply backlog. The apply timestamp is the transition to apply_queued. |
| [Stale leases](sql/stale-leases.sql) | In-flight plan or apply leases already due at D1’s clock. Reconciled terminal runs leave this result. |
| [Private prelaunch](sql/private-prelaunch.sql) | Private claims without a recorded Job launch. Compare each age with the Job launch budget. |
| [Pool readiness](sql/pool-readiness.sql) | Named private pools, including empty pools, with recent heartbeats from listeners with valid identities and reported free slots. |
| [Listener health](sql/listener-health.sql) | Listener heartbeat, identity expiry and last reported capacity per pool. |
| [Run history](sql/run-history.sql) | Recent run status and durable plan/apply claim times. |
| [Diverged workspaces](sql/diverged-workspaces.sql) | Active divergence fences and the most recent diverged run in each workspace, if one exists. |
| [Recovery audit](sql/recovery-audit.sql) | Recovery receipts, committed version and transfer, and whether the version is still current. |
| [State activity](sql/state-activity.sql) | Recent state, lock, unlock and restore audit records. |
| [Expired transfers](sql/expired-transfers.sql) | Expired unresolved reservations still awaiting an initial cleanup pass. Use gateway and Worker events for rejected requests and stage failures. |

Pool readiness uses a 180-second window matching three default upstream heartbeat intervals. Use three times the installed listener interval if it is customized. The query returns up to 100 pools with the fewest slots first. Available slots come from listener reports. Workspace assignment, job admission, and live Kubernetes capacity require their own checks.

D1 durably records state commits and recovery even when telemetry is disabled or expired. A terminal run row establishes the result. A terminal status alone does not establish whether expiry or another failure caused it.

### Local validation

~~~sh
TERRAPOD_POC_ROOT=/path/to/pinned-checkout/cloudflare-poc python3 cloudflare-observability/test_queries.py
~~~

Use the checkout at `40b796445b07e56b14ffb866f16e61ccead3bb86`. The tests apply the actual PoC migrations to in-memory SQLite and exercise each SQL file with synthetic data. Query Builder examples require stored events from the selected Worker or Container.

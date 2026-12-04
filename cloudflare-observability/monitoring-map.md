# Mapping Kubernetes monitoring to the Cloudflare PoC

This map follows the repository’s [monitoring families](../docs/monitoring.md), [Grafana dashboard](../helm/terrapod/dashboards/terrapod-overview.json) and [Helm API alerts](../helm/terrapod/templates/prometheusrule-api.yaml). Use the [queries](README.md) and [runbook](runbook.md) for the Cloudflare deployment. Signal and threshold coverage below describes operator checks. It does not install dashboards or notification rules.

## Dashboard panels

| Section | Pinned panel | Cloudflare or fixture signal |
| --- | --- | --- |
| API | API availability | Probe the configured control availability endpoint externally. Check Worker invocation outcomes for requests that reached the Worker. |
| API | Request rate by status | Count control Worker invocation events by response status. Use request.complete by operation for application-level diagnosis. |
| API | 5xx error ratio (5m) | Divide the five-minute 5xx count by all completed invocations in the same window. Treat a zero denominator as no traffic. |
| API | Request latency (quantiles) | P95 and P99 of request.complete duration_ms by operation. Use platform Worker analysis for requests that never produced completion events. |
| API | Auth failures by reason | Group request.complete 401 and 403 results by operation. Dedicated auth-reason and identity-provider series remain unavailable. |
| Runs | Runs created by source | D1 run-history gives current records created in the time window. The original source grouping is uncovered. |
| Runs | Run terminal outcomes | D1 run-history grouped by terminal status. A successful plan-only run may end at applied without an apply attempt. |
| Runs | Plan / apply duration (p95) | Separate claims and Container lifecycle by phase. Container duration is process lifetime. The current durable data does not provide exact per-phase wall time for every terminal path. |
| Runs | Run state transitions | D1 run_status_events records supported successful milestones. D1 run-history also shows the current terminal status. Full failed/cancelled transition counts are uncovered. |
| Scheduler & Listeners | Scheduler task executions | Worker scheduled invocation times and outcomes. Separate maintenance and idle periods from anomalous missing ticks. |
| Scheduler & Listeners | Reconciler executions (5m) | Complete scheduled Worker invocations and D1 stale-leases. A successful tick is evidence of execution. Inspect persistent overdue leases for incomplete reconciliation. |
| Scheduler & Listeners | Listener heartbeats & launch failures | D1 pool-readiness, listener-health and private-prelaunch. Correlate the listener and Kubernetes Job by run phase. |
| VCS, Caches & Infrastructure | VCS poll duration (p95) & detections | Uncovered. The pinned VCS poller series has no PoC equivalent. |
| VCS, Caches & Infrastructure | Cache hit ratio (1h) | Uncovered. Workspace cache behavior is distinct from the upstream binary/provider cache hit ratio. |
| VCS, Caches & Infrastructure | Infrastructure errors | D1 and R2 binding spans plus Worker response outcomes. Queue operations have native metrics. Redis is absent from this PoC. |
| VCS, Caches & Infrastructure | State versions & lock conflicts | D1 state-activity, transfer events, and control 409s scoped to lock operations. Inspect the operation before counting a 409 as a lock conflict. |

## Alert names

| Pinned alert | Cloudflare operator check |
| --- | --- |
| TerrapodAPIDown | External control availability probe. Use Worker invocation outcomes to localize the outage. |
| TerrapodHighErrorRate | Compare control 5xx to all control requests over the same window and account for traffic volume. |
| TerrapodHighRequestLatency | Check control request p99 by operation and correlate slow calls with binding spans. |
| TerrapodRunsStuck | Inspect queued age and stale leases, then correlate claim, launch and terminal observations. Check recurring age after reconciliation. |
| TerrapodListenerLaunchFailures | Check private listener Job creation errors and their matching attempt. D1 private-prelaunch gives missing acknowledgements. A missing acknowledgement alone cannot establish a launch failure. |
| TerrapodListenerPrelaunchTimeouts | Inspect private-prelaunch age and lease expiry, then check whether the Job exists. Exact historical timeout counts are uncovered without durable failure causes. |
| TerrapodReconcilerStalled | Check for missing scheduled invocations during normal service and rising age in D1 outbox and stale-leases. |
| TerrapodSchedulerTaskFailing | Consult scheduled Worker invocation failures. Use D1 symptoms to identify which pending operation is affected where individual tasks lack telemetry. |
| TerrapodDatabaseErrors | Check failed D1 binding operations and matching control/cron outcomes. |
| TerrapodRedisErrors | Inapplicable to the PoC. Monitor Queue, D1, and Durable Object delivery independently. |
| TerrapodStorageErrors | Check failed R2 staging/commit operations, transfer outcomes, and gateway readiness. |
| TerrapodHighBinaryCacheMissRate | Uncovered. Worker analytics and Container start latency do not measure Terraform/OpenTofu binary cache misses. |
| TerrapodRetentionErrors | Check scheduled errors and age of unresolved expired transfers. Complete per-category retention counters are uncovered. |

## Monitoring families

| Pinned family | Coverage in the Cloudflare PoC |
| --- | --- |
| HTTP (API) | Worker outcomes, application request status and durations, optional external availability probing. |
| Runs | D1 queue, current status, claims, stale leases and divergence, plus Worker, hosted Container and private Job observations. |
| Component readiness and HA replication | Gateway process and dependency readiness. Kubernetes replica counts and follower replication/backfill series are inapplicable. |
| Scheduler | Scheduled invocations and D1 reconciliation, state outbox backlog and Cloudflare Queue native metrics. The upstream scheduler trigger lane and deduplication counters are uncovered. |
| VCS and VCS API budget | Upstream poller detections, request attribution and provider rate limits are uncovered. |
| Storage | Gateway stage and commit results, readiness, R2 binding spans and D1 transfer receipts. |
| Auth | Worker request statuses and operations. Identity-provider and exact authentication-reason series remain uncovered. |
| Cache | Binary and provider cache hits and misses are uncovered. |
| Infrastructure | Cloudflare Worker outcomes, D1/R2/DO binding traces, Queue metrics and specific gateway outcomes. Redis series are inapplicable. |
| State | State commits, lock/activity and recovery audit, workspace divergence and rejected stale state writes. |
| Retention | Scheduled invocation outcomes and unresolved expired transfer reservations. Category counts, reap-blocked signals and cleanup duration remain uncovered. |
| Listeners (API-side) | D1 enrollment status, heartbeat and reported capacity, claim and launch acknowledgement. Exact per-pool queued counts depend on eligible pool policy. Workspace-wide failover gauges are uncovered. |
| Listeners (self-reported) | Collect Kubernetes listener and Job observations from the private environment. Workers Observability does not ingest Kubernetes logs automatically. |
| Web (Next.js) | Inapplicable to this deployment profile. |

## Additional Cloudflare checks

Watch oldest unacknowledged message age and dead-letter outcomes for the state outbox Queue. Check Gateway readiness and transfer failures by operation. Treat unresolved state divergence as an operator recovery condition and confirm recovery from the D1 audit even when telemetry is unavailable.

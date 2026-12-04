# Ansible orchestration integration

The pinned beta.7 workspace page already has Ansible settings (`web/src/app/workspaces/[id]/page.tsx`). Add template, workflow, schedule and launch views there, preserving the existing workspace configuration and inventory flows. Use `web/src/lib/api.ts` `apiFetch` and the existing authenticated BFF; route `/api/v1/ansible/*` to the controller and propagate the authenticated actor. Do not trust browser-supplied actor, workspace grants or runner identity. The isolated Worker resolves synthetic resources through its fixture adapter. Wire the production resolver during integration.

Set `ANSIBLE_AUTH_MODE=terrapod` on the controller deployment to accept Phase 1 D1 bearer sessions. The browser login must issue the same `cli.` bearer format into `identity_tokens`, as the Cloudflare WebUI OIDC adapter does. The upstream Redis-backed browser login requires a session bridge to this identity service. In the disposable `cf` configuration, set `TP_ANSIBLE_AUTH_MODE=terrapod` to populate that binding. The controller and TerraPod identity service must share the D1 control database. Apply the controller schema alongside the existing `workspaces`, `identity_tokens`, and `identity_grants` schema. Integrators must allocate unique migration versions when composing the two migration sets. This mode authenticates the hashed bearer token and checks its current workspace grants, token expiry, revocation, and workspace deletion. It does not accept the fixture human tokens. The runner remains on its own authentication path.

Provision `ansible:manage` and `ansible:approve` through a trusted administrator in the integrated deployment. The current TerraPod control API's identity grant allowlist needs to include both capabilities before it can administer those grants. `GET /workspaces/:id/permissions` returns the authenticated actor and current Ansible capabilities to a workspace reader. It also indicates whether the disposable Container dispatch handler is configured.

Set the WebUI's server-side `ANSIBLE_API_URL` when the Ansible controller is a separate Worker. The workspace tab uses the Phase 1 browser session and capability probe. The browser uses the same-origin BFF for launch, approval, cancellation and private artifact downloads.

For scoped Vault credentials, bind the Phase 1 private `SECRET_DOCS` bucket and `BROKER` Worker service and use an independent random `ANSIBLE_CREDENTIAL_KEY` secret. Apply the existing `secret_versions` and `secret_delivery_audit` schema. The disposable Container configuration supplies these bindings when `TP_ANSIBLE_SCOPED_CREDENTIALS=1`. Create a `configure-credentials` version for the launch workspace and store its SOPS document at `<workspace>/<version>.json`. A template references that version by ID. The controller pins its ciphertext digest and releases the validated Vault payload only to the scoped capability for a live attempt. It records an audit row before release. The native supervisor uses temporary files for Vault passwords and exposes survey values to the playbook under `terrapod_survey`.

All paths below start with `/api/v1/ansible`. Lists take `?workspace-id=WORKSPACE` and support `page[number]` and `page[size]`.

- `GET, POST /job-templates`; `GET, PATCH, DELETE /job-templates/:id`; `GET, PUT /job-templates/:id/survey`; `POST /job-templates/:id/launch`.
- `GET, POST /workflow-templates`; `GET, PATCH, DELETE /workflow-templates/:id`; `GET, PUT /workflow-templates/:id/survey`; `POST /workflow-templates/:id/launch`.
- `GET, POST /schedules`; `GET, PATCH, DELETE /schedules/:id`. Schedules specify `target-kind`, `target-id`, cron, timezone, answers and enabled; enabling requires launch permission. The owner edits or enables; a manager may disable. Respect version conflicts and blocked state.
- `GET /launches`, `GET /launches/:id`; `POST /launches/:id/actions/cancel`; `POST /launches/:id/nodes/:node/actions/approve` or `/deny`. Render graph nodes and edges from the launch; expose decisions only when permitted and awaiting approval. A launcher cannot approve their own launch.

For a manual launch, send a unique `Idempotency-Key` for the user's intent; retry the same body with the same key after an uncertain response. Reusing it for different content is a conflict. Example:

```http
POST /api/v1/ansible/job-templates/example-template/launch
Content-Type: application/vnd.api+json
Idempotency-Key: example-launch-001

{"data":{"type":"launches","attributes":{"answers":{"environment":"staging","replicas":2}}}}
```

Survey questions are an array of `{name,type,required?,default?,choices?}` with scalar types `string`, `integer`, `number`, `boolean`, or `choice`; choice values come from `choices`. Survey PUT sends `data.attributes.questions`. Answers are nonsecret, typed and pinned at launch. Do not present them as a secret channel. Template selectors are resolved and pinned at admission; the job's source ref is `source-revision`, while the numeric `revision` is the definition's optimistic concurrency version.

The controller enforces workspace capabilities: `run:read` for reads, `ansible:manage` for definitions and schedules, `run:apply` for launches, `run:cancel` for cancellation and `ansible:approve` for approval decisions. The BFF must preserve these checks and return errors to the UI; UI gating is not authorization.

The trusted runner adapter uses `POST /claims` with JSON:API attributes `{ "claim-id": "unique-claim" }`, then `GET /attempts/:id` and `POST /attempts/:id/events`. The claim response includes the pinned job only while its lease is active. Events carry JSON:API attributes with increasing integer `sequence` and `kind` of `heartbeat`, `result`, or `stopped`; a result also carries `status` and `result`. Retry the latest event using the same content and sequence. Earlier sequences and changes to accepted content return a conflict. The runner must persist execution deduplication by attempt ID before starting a playbook. Runner identity and workspace/pool binding must come from trusted authentication, and runner access must stay separate from the browser BFF. Production adapters must resolve and authorize immutable source, inventory, image, pool and credential references and deliver execution material through the existing runner's trusted channels.

A result contains `targets` and exactly one `hosts` row per target, with status `ok`, `changed`, `failed`, `unreachable`, `skipped`, or `unreached`. A stopped acknowledgment may include this partial result, marking unfinished targets `unreached`. Cancellation waits for active runners to stop; an expired attempt is reconciled rather than automatically replayed. Preserve partial results and require an explicit new launch for a retry; do not silently rerun completed hosts or assume a failed/expired attempt made no changes. Any host-selective retry policy requires a separately authorized adapter and a proven mapping from recorded targets to a bounded inventory.

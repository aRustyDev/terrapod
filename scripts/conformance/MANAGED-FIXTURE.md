# Private managed execution fixture contract

Use the pinned source and an isolated candidate snapshot. Keep the candidate control writer in D1 and state and artifacts in private R2. Run the unchanged beta.7 listener and runner images by digest in an independently owned Linux Kubernetes fixture. Give each side a new listener pool, one-use join token, and assigned `agent` workspace. [Pinned image and client digests](receipts/beta7-managed-local.json)

## Verify managed OpenTofu

1. Reach each local control fixture from the guest through an outbound relay. In the verified setup, a pod reached a private guest bridge and the guest initiated a vsock connection to host loopback. A host-origin connection to the guest relay timed out.
2. Use a fresh TLS certificate for the CLI relay and pass its CA in `SSL_CERT_FILE` on Linux. Run stock OpenTofu 1.12.4 with a temporary HOME and CLI config containing the fixture token. Set the `cloud` block to the fixture authority and assigned workspace. Use a provider-free configuration.
3. Run `tofu init -input=false` and `tofu plan -input=false`. Keep the API and relay live until the CLI exits. Record exit codes and which remote logs the client reads. Correlate the public run ID with the Job's `terrapod.io/run-id` and `terrapod.io/phase` labels. Require a completed Job and an observed artifact upload.
4. Preserve exact public statuses. The pinned source returned `planned`; the candidate returned `planned_and_finished`. Both clients completed. [Status parity issue #157](https://github.com/aRustyDev/terrapod/issues/157)

The ARM64 guest needed `OPENSSL_armcap=0` in the isolated listener environment and runner `extra_env`. The first candidate CLI run received a fixture-local loopback log URL the guest could not reach. The successful retry forwarded the same authority through the guest's outbound relay. [ARM64 startup issue #143](https://github.com/aRustyDev/terrapod/issues/143)

## Verify interrupted apply and recovery

Import `exerciseInterruptedApply(fixture, options)` from `managed/recovery-workflow.mjs`. The fixture supplies its loopback `origin`, synthetic `adminToken`, and any loopback `controlOrigin` or `transferOrigin` used for signed transfers. Options supply the assigned `workspaceId`, `platform` (`native` or `candidate`), any advertised private `guestOrigin`, and both Job observers. The scenario stages its own provider-free configuration and synthetic state.

Use `observeCheckpoint({runId, marker})` to identify the apply Job and confirm its owned runner pod wrote `/tmp/tpconf-<marker>` with the exact marker bytes. Return `{runId, uid, markerObserved: true}`. Use `observeStop({runId, uid})` to confirm that exact Job is absent or terminal and its owned pods are gone or terminal. Return `{runId, uid, stopped: true}`. `managed/recovery-observers.mjs` implements this exchange in a private mode-0700 caller-owned directory. The fixture writes one `*.request.json` per operation, and the guest operator atomically publishes the matching `*.reply.json`. Keep fixture credentials outside this exchange.

The scenario checks a successfully applied baseline, interrupts a later apply at its checkpoint, and records the public run status and state pointer. It uploads a reviewed version using the pinned native TFE state upload or the candidate `recover-state` action, then checks the exact recovered bytes and the resumed state's unique output marker. It also records the public run relationship when the fixture returns it. The optional `probeStale` observer requires independent proof that the identity was authorized for each operation before cancellation. The recorded fixture runs did not exercise that observer.

## Receipt integration

The default API comparison reports managed cases as blocked unless the adapter provides the managed capability. The independent receipt records completed execution and the terminal-status mismatch. Hosted verification remains separate. Keep fixture tokens, TLS keys, raw Job logs, and synthetic state bodies outside comparison artifacts.

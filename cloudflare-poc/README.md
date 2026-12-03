# TerraPod on Workers

This project implements a proof-of-concept control plane against TerraPod v2.0.0-beta.7. [Upstream release](https://github.com/mattrobinsonsre/terrapod/releases/tag/v2.0.0-beta.7)

## Run the proof

Install Node on a supported Cloudflare CLI version, Go 1.24 or later, OpenTofu, and SOPS. From this directory run the following.

    npm ci
    npm ci --prefix broker
    npm run typecheck
    npm run build
    npm run build --prefix broker
    TP_TOFU_BIN="$(command -v tofu)" TP_SOPS_BIN="$(command -v sops)" TP_LARGE_STATE=1 npm test

The test harness starts disposable Workers, D1, R2, a Queue, a Durable Object, and loopback Go services. It exercises real OpenTofu and SOPS when their paths are supplied. The large-state fixture is synthetic and generated as a stream.

## Service placement

The control Worker owns D1, grants, workspace fences, canonical version pointers, audit, and the outbox. The private crypto broker gets a deployment encryption root from its own Cloudflare Secret. Its SOPS helper runs in an isolated Linux Container with outbound internet disabled. Run outputs, stage objects, canonical state, and encrypted secret versions use separate private R2 buckets.

The transfer gateway validates grants through the Worker, holds a single per-upload key, and writes ciphertext to the exact staging object designated by the Worker. Only the Worker can promote the object and publish its version. The Cloudflare profile uses Spectrum TCP passthrough to a gateway Container that terminates TLS and stops after the last connection closes and the idle grace period expires. Build the gateway with Go or its Dockerfile. `TP_ALLOW_LOCAL_HTTP` is for the isolated loopback test harness.

Start native fixture attempts using runner/once.mjs with TP_CONTROL_URL, TP_RUNNER_TOKEN, and TP_TOFU_BIN. The PoC runner executes user-provided configuration, so use a disposable isolated runtime with only fixture inputs. The controller defaults to managed execution. An administrator can explicitly enable local execution on an unlocked workspace.

## Deploying a hosted proof

Apply the SQL migrations in order to a dedicated D1 database. Bind the private state, staging, artifact, and secret buckets, state outbox and dead-letter queues, Durable Object namespaces, and broker service binding. Configure separate bootstrap, transfer, runner and grant signing secrets. Bind the S3 signing credentials exclusively to the staging bucket, set the public and transfer origins, and configure the account-owned Worker hostname. Keep the key broker private and set its ENCRYPTION_ROOT to a backed-up, cryptographically random 32-byte value encoded as hex.

The isolated Cloudflare PoC configurations use cf deploy --mode poc in the broker and control projects. Its hosted harness tests real Cloudflare bindings and S3 signed staging with a temporary loopback gateway and runner. It takes the private control secrets file path and the same TP_TOFU_BIN and TP_SOPS_BIN variables as the local suite.

    node test/hosted-poc.mjs /private/path/to/poc-control-secrets.json

### Cloudflare Containers and Spectrum

Install the compute project with `npm ci --prefix compute`. Deploy it with `cf deploy` from `compute/` and provide its four secrets. `TRANSFER_TOKEN` and `RUNNER_TOKEN` correspond to the control Worker. `TLS_CERT_PEM` is the full chain for the public transfer hostname and `TLS_KEY_PEM` is its private key. Supply those through `--secrets-file` from a protected path. Use the Spectrum TCP Worker origin on port 443 and the compute Worker's immutable tag. The PoC uses `upload-poc.example.test` on Pro. [Spectrum Worker origins](https://developers.cloudflare.com/spectrum/how-to/route-tcp-traffic-to-a-worker/)

Deploy the control project with `cf deploy --mode poc-spectrum` after the transfer hostname passes `GET /readyz`. Set `TRANSFER_URL` to the public HTTPS transfer origin. The compute Worker dispatches separate one-shot OpenTofu Container attempts for the plan and for its approved apply.

    TP_HOSTED_CHECK=stock-boundary node test/hosted-poc.mjs /private/path/to/poc-spectrum-control-secrets.json
    TP_HOSTED_CHECK=managed node test/hosted-poc.mjs /private/path/to/poc-spectrum-control-secrets.json

Use the same OpenTofu and SOPS environment variables as the local suite. The boundary check prepares a stock-serialized 256 MiB state and uses stock `tofu state push` in an empty local-execution workspace. The regular Miniflare suite uses an authenticated staging binding for its disposable R2 backend.

### Private listener qualification

Build the unchanged listener from TerraPod `v2.0.0-beta.7` at commit `9f90abaad84d50556ee3bcd705eb9569439b5f35` using its `docker/Dockerfile.listener`. Build this project's `runner/Dockerfile` for the Kubernetes executor. Load both images into a disposable kind cluster named `terrapod-phase1` with the image names in `deploy/kind/listener.yaml`. Apply the manifest to that cluster.

To qualify the pinned upstream runner as well, build `docker/Dockerfile.runner` from that same pinned source after building the two static helper binaries using the upstream CI recipe, and load it as `terrapod-phase1-upstream-runner:beta7`. Set `TP_UPSTREAM_RUNNER=true` on each harness invocation. Private and either-pool runs then use real uploaded configuration archives, and the harness checks the runner image on the resulting Jobs. The isolated transfer gateway must forward ordinary requests to the isolated control Worker and intercept fixed-path state and artifact uploads. The listener uses the transfer origin as its API origin in this mode. The hosted pool continues to use the prototype executor, so a successful run does not establish hosted upstream-runner parity.

Provide an empty, protected fixture directory for non-secret listener and run receipts. The isolated scale harness creates a private pool and single-use join token, stores that token in a Kubernetes Secret, and lets the unchanged listener join and create its own credentials Secret. Its race action restarts the listener, runs hosted and pool-assigned private jobs, and probes certificate renewal, including the PEM proof used after restart. Actual hosted join, private Job execution, and the listener's automatic renewal loop remain qualification gates until exercised against the deployed candidate.

A run can select `hosted`, `private`, or `either`. The hosted dispatcher and private listener contend against the same D1 transition, which writes one durable attempt receipt per phase. State recovery requires an administrator to reserve a replacement against the current state version and send it through the signed Spectrum upload URL. A committed recovery releases its fence and retains state history.

## Parity

The current code covers the fenced state slice, a managed OpenTofu fixture, a private SOPS helper, and local recovery and queue settlement. The full client surface, Ansible/Tower workflows, Next.js UI, upstream listener, production runner pool qualification, registry, migration, and HA remain separate integration work.

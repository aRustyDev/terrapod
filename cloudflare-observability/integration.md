# Cloudflare runtime integration

Apply `runtime.patch` from a separate checkout at `1c40e2fe58c733aeaf77f4b51ee229f58a5ec027`, which includes the commit-pinned VCS fixture in [#34](https://github.com/aRustyDev/terrapod/pull/34). The patch preserves the VCS reconciliation path and runner upload-origin and state snapshot checks. The patch adds correlation to the control and compute Workers, runner, transfer gateway, and state outbox. The correlation fields are operational telemetry. D1 holds the durable claim, state commit, and recovery receipts.

The first hosted deployment used the earlier Cloudflare fixture at `40b796445b07e56b14ffb866f16e61ccead3bb86`. The [earlier runtime patch](https://github.com/aRustyDev/terrapod/blob/4c86c44deb2c35b611e406fc19bd96dde4ee1f9d/cloudflare-observability/runtime.patch) reproduces that source baseline.

```sh
git apply --check /path/to/cloudflare-observability/runtime.patch
git apply /path/to/cloudflare-observability/runtime.patch
cd cloudflare-poc
npm ci
npm run typecheck
node --test --test-concurrency=1 test/*.test.mjs
(cd transfer && go test ./...)
```

Set `TP_OPENSSL_BIN` to an OpenSSL binary with Ed25519 support when the system binary lacks it. Set `TP_TOFU_BIN` to the actual OpenTofu 1.12.4 executable to exercise the stock-client and managed-run scenarios in the isolated runner environment. Run the managed-execution test with `TP_TEST_DISABLE_TELEMETRY=true` to verify its D1 audit and recovery assertions without custom events.

Use a fresh `TP_FIXTURE_PREFIX=terrapod-obs-<8-to-12-lowercase-hex>` and set `TP_WORKERS_SUBDOMAIN` to the account's existing Workers subdomain. Generate fixture credentials in a new private directory outside the checkout with `node deploy/create-fixture-secrets.mjs`. Build and deploy the broker, compute Worker, and control Worker with `cf deploy --mode fixture --secrets-file` and the secrets declared by each Worker. Omit `VCS_FIXTURE_KEY` from the observability control upload. Apply the control schema to the dedicated D1 database. Verify the previewed bindings before uploading and use the assigned Workers hostname for this fixture. The broker and compute Worker are private with service bindings.

```sh
TP_HOSTED_SMOKE=yes node deploy/observability-smoke.mjs /path/to/control.json /path/to/new-receipt.json
```

Verify the smoke receipt's state version matches a delivered D1 outbox entry. Query Workers logs for the run and the outbox event, and search the gateway steps by the transfer ID recorded on the state version. Use the control version, compute version and fixture-specific query output in the qualification record.

Hosted queue qualification used one synthetic failed delivery on the dedicated outbox. The live control log correlated the initial attempt and three retries by request and outbox event IDs. The source backlog returned to zero, the target DLQ contained the same message, and D1 contained no matching state version or outbox row. Retained log queries need an account credential with Workers Observability query permission. See [qualification issue #80](https://github.com/aRustyDev/terrapod/issues/80).

For isolated named-pool validation, deploy the fixture's private signer from `listener-ca/` before deploying the control Worker with `TP_FIXTURE_LISTENER_CA=true`. Supply a newly generated Ed25519 CA certificate and private key to the signer through its fixture-only secret file. Create one named pool and one-use join token through the control API, then enroll and send an authenticated heartbeat. Verify the response request ID in control logs and inspect the matching D1 pool and listener results. The signer's Worker is private and its Container starts with internet disabled.

The fixture forwards uploads over a Workers service binding to the gateway Container. Production-style TCP ingress and private listener Jobs require their own qualification. Confirm deployed platform redaction of capability-bearing routes, including native span fields, before any production integration. `TP_TELEMETRY_DISABLED=true` on the Worker bindings disables the added application events and span attributes and does not participate in any D1 mutation.

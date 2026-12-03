# Cloudflare runtime integration

Apply `runtime.patch` from a separate checkout of the public Cloudflare fixture at `40b796445b07e56b14ffb866f16e61ccead3bb86`. The patch adds correlation to the control and compute Workers, runner, transfer gateway, and state outbox. The correlation fields are operational telemetry. D1 holds the durable claim, state commit, and recovery receipts.

```sh
git apply --check /path/to/cloudflare-observability/runtime.patch
git apply /path/to/cloudflare-observability/runtime.patch
cd cloudflare-poc
npm ci
npm run typecheck
node --test --test-concurrency=1 test/*.test.mjs
(cd transfer && go test ./...)
```

Use a fresh `TP_FIXTURE_PREFIX=terrapod-obs-<8-to-12-lowercase-hex>` and set `TP_WORKERS_SUBDOMAIN` to the account's existing Workers subdomain. Generate fixture credentials in a new private directory outside the checkout with `node deploy/create-fixture-secrets.mjs`. Build and deploy the broker, compute Worker, and control Worker with `cf deploy --mode fixture --secrets-file` and each role's file. Apply the control schema to the dedicated D1 database. Verify the previewed bindings before uploading and use the assigned Workers hostname for this fixture. The broker and compute Worker are private with service bindings.

```sh
TP_HOSTED_SMOKE=yes node deploy/observability-smoke.mjs /path/to/control.json /path/to/new-receipt.json
```

Verify the smoke receipt's state version matches a delivered D1 outbox entry. Query Workers logs for the run and the outbox event, and search the gateway steps by the transfer ID recorded on the state version. Use the control version, compute version and fixture-specific query output in the qualification record.

The fixture forwards uploads over a Workers service binding to the gateway Container. Production-style TCP ingress and private listener Jobs require their own qualification. Confirm deployed platform redaction of capability-bearing routes, including native span fields, before any production integration. `TP_TELEMETRY_DISABLED=true` on the Worker bindings disables the added application events and span attributes and does not participate in any D1 mutation.

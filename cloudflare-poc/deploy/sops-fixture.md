# Isolated hosted SOPS fixture

Use `poc-sops-fixture` with a fresh `TP_SOPS_FIXTURE_PREFIX` matching
`terrapod-sops-` followed by 8–20 lowercase hexadecimal characters. Set
`TP_SOPS_FIXTURE_SUBDOMAIN` to the existing account's workers.dev label.
The only public service is the control Worker at
`https://<prefix>-control.<subdomain>.workers.dev`. The broker and compute
Workers are private service bindings. The gateway uses the private
Container HTTP port, with HTTPS terminated by the control Worker.
Signed state and configuration fixture uploads have a 1 MiB limit and
use real encryption before staging ciphertext in private R2.

Deploy broker and compute before control. Use the repository-pinned
`cf` CLI from the respective project directories with
`deploy --mode poc-sops-fixture --secrets-file <private-json>`. The
broker secrets JSON contains `ENCRYPTION_ROOT` as 32 random bytes
encoded in lowercase hex. The compute secrets JSON contains
`RUNNER_TOKEN` and `TRANSFER_TOKEN`. The control secrets JSON contains
those same fixture values and independent `ADMIN_TOKEN` and
`GRANT_SIGNING_KEY` values. Create credentials exclusively for this
fixture and keep the JSON files private. Apply the checkout's complete
D1 migration sequence to `<prefix>-control` before running the smoke
check.

From `cloudflare-poc`, set `TP_SOPS_BIN` to a local SOPS binary and run
`node test/sops-fixture-hosted.mjs <private-control-secrets-json>`. The
smoke check creates a disposable remote workspace, encrypts separate
random canaries, and queues a real hosted OpenTofu run. It waits for and
approves the exact saved plan. The pinned external data provider
verifies the plan-phase canary's hash. The apply provisioner separately
verifies the apply-phase hash and exercises log redaction. The check
reads committed state and both run logs and reports only resource IDs
and status. It uses the public OpenTofu provider registry to install the
external data provider. The synthetic tokens have no Cloudflare
permissions and the fixture makes no Cloudflare provider API calls.

After collecting evidence, remove only the resources named for the fresh
prefix. The fixture has three Workers, their associated Containers and
Durable Object namespaces, one D1 database, two queues, and four R2
buckets. The buckets use the suffixes `-state`, `-state-staging`,
`-artifacts`, and `-secrets`.

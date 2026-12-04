# Cloudflare-native TerraPod configure

The parity reference is TerraPod `v2.0.0-beta.7` at `9f90abaad84d50556ee3bcd705eb9569439b5f35`. This directory contains the Cloudflare-native PoC and an independent staging entrypoint for the configure foundation.

## Validation

Run `npm ci`, `npm run typecheck`, and `npm test` from this directory. The tests use disposable Miniflare D1 and R2. Set `TP_TOFU_BIN` to the exact OpenTofu binary to run the pinned CLI checks.

## Isolated staging

Create a new D1 database named `<prefix>-control` and a private R2 bucket named `<prefix>-artifacts`. Supply the new database ID as `TP_ANSIBLE_STAGING_D1` and a `terrapod-ansible-staging-<12 lowercase hex characters>` prefix as `TP_ANSIBLE_STAGING_PREFIX`. Apply the migrations to that database. From `cloudflare-poc/ansible-staging`, run `npm ci` and then `npx cf deploy --no-provision --secrets-file <protected-file>` with fresh independent values for `CONFIGURE_POOL_TOKEN` and `CONFIGURE_STAGING_TOKEN`.

The staging operator bearer grants access to the synthetic fixtures. The different pool bearer claims work for the dedicated pool and acknowledges termination. The runner uses a lease and workspace fence for archive reads, heartbeats, target receipts, artifacts, and completion. The archive digest identifies the input. The R2 bindings and all operator data routes require authentication. The health endpoint returns an empty response.

`node deploy/standalone-smoke.mjs ORIGIN ARCHIVE IMAGE_DIGEST SECRETS_FILE` launches a trusted fixture and verifies a changed host, artifact access, and a stable OpenTofu state-version count. Start a native runner in the dedicated private pool to execute the assignment.

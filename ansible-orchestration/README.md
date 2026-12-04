# TerraPod Ansible orchestration

This standalone Cloudflare Worker implements workspace-scoped Ansible job templates, surveys, launches, workflow graphs, approvals, and schedules. TerraPod v2.0.0-beta.7 at `9f90abaad84d50556ee3bcd705eb9569439b5f35` is the integration reference. The HTTP fixture runner exercises the controller contract with synthetic hosts, immutable references, and outcomes.

## Local verification

Run `npm ci`, `npm run typecheck`, `npm test`, and `npm run build` with Node 26. The suite uses Miniflare with a loopback listener. Its restart test reopens the same temporary D1 directory.

## Disposable hosted verification

1. Choose a fresh name matching `terrapod-ansible-qual-<12 lowercase hex characters>` and set `TP_ANSIBLE_FIXTURE`. Provision a D1 database with that exact name in the intended Cloudflare account.
2. Run `cf d1 migrations apply <database-uuid>` from this directory. Seed this database only with `test/fixture-grants.sql`.
3. Generate fresh fixture tokens with `fixtureCredentials()` from `test/smoke.mjs`. Put the stringified result under `FIXTURE_CREDENTIALS` in a protected JSON secrets file outside the checkout.
4. Run `cf deploy --mode hosted --secrets-file <protected-file>`. The binding names belong to this fixture. Keep the artifact bucket private. Then run `node test/hosted.mjs <worker-url> <protected-file>`. The schedule and timeout checks wait for a Cloudflare Cron Trigger.
5. Delete the fixture Worker first, then its empty artifact bucket and its D1 database by UUID. Confirm absence and remove the fixture-only secrets.

The fixture keeps a bounded launch snapshot and inline per-host results in D1. Use small synthetic host sets. Production result storage and scheduler fairness are tracked separately. See [integration details](INTEGRATION.md) for real runner, credential, artifact, and WebUI wiring.

## Native Container qualification

Container mode uses the Linux executor from TerraPod's execution branch at `e883d5c692c43d6ad695e28328f8b6898a890047`. Export that commit's `cloudflare-poc/runner/ansible` directory with `git archive` into an isolated Docker context and build its Dockerfile for `linux/amd64`. Build `native/Dockerfile` with that local image as `NATIVE_BASE`. Push the derived image under a new Cloudflare registry name and record the returned manifest digest.

Use a fresh `terrapod-ansible-container-<12 lowercase hex>` name for `TP_ANSIBLE_FIXTURE` and its D1 database. Apply migrations and fixture grants as above. Generate the protected file with `node test/prepare-native-fixture.mjs <new-secret-file>`. Set `TP_ANSIBLE_NATIVE_IMAGE` to the full registry reference with the verified digest and `TP_ANSIBLE_NATIVE_ORIGIN` to the matching Worker origin. Deploy with `cf deploy --mode container --secrets-file <new-secret-file>`. Run `node test/native-container.mjs <origin> <new-secret-file> <image-reference>`.

After approval, the operator dispatches the isolated one-shot Container. The supervisor adapts the native runner's claim, heartbeat, and completion operations to the orchestration API. Artifact reads require workspace access and return bytes from private R2 with the recorded digest. The playbook uses an in-Container Linux target and verifies a write by reading the file it created. The fixture accepts one Container job per launch and uses synthetic identity and source inputs with an empty credential set. The integration guide describes Phase 1 browser sessions, Vault credentials and the WebUI BFF. External target networking and machine credentials require additional adapters.

After the smoke test, delete the session-owned Worker and Container application, remove the fixture image tag, empty and delete the exact private bucket, delete the fixture database, and remove the generated secrets file. Verify the resource lookups.

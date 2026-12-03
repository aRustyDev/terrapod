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

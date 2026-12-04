# Cloudflare TerraPod VCS fixture

This proof implements the default merge-then-apply workflow for explicitly linked OpenTofu workspaces. Its contract reference is TerraPod `v2.0.0-beta.7`, commit `9f90abaad84d50556ee3bcd705eb9569439b5f35`.

## Verify locally

From this directory, install the locked Node dependencies with `npm ci`. Run `npm run typecheck` and `npm test`. Miniflare supplies isolated D1, R2, and synthetic providers. Listener tests require OpenSSL with Ed25519 support. Set `TP_OPENSSL_BIN` when the system OpenSSL lacks it. The runner uses a root-level gzip archive and the existing configured-run contract. The local regression suite can also use an installed OpenTofu binary via `TP_TOFU_BIN`.

The fixture exercises administrator-managed connections at `/api/v1/vcs-connections`, workspace linking through the TFE API, GitHub and GitLab events under `/api/v1/vcs-events`, and run metadata under `/api/tfe/v2/runs`. The fixture-only admin route `POST /api/v1/vcs-poll` runs the same reconciliation used by scheduled polling. Repository contents, credentials, and status targets are synthetic.

## Integrate and qualify

Use a dedicated deployment prefix, Workers subdomain, D1, private R2, generated fixture secrets, and fresh Linux compute. Apply the SQL migrations in order. Deploy the private provider fixture, key broker, compute, and control profiles, then run `node provider-fixture/smoke.mjs` with the isolated fixture origin and credentials. Keep provider traffic on the service binding. The control Worker owns all control-plane writes. The fixture transfer path uses its own authenticated staging bucket binding.

Run admission writes the configuration version, run, and replay decision together. Both approval and an apply claim require a current VCS source binding. Speculative and drift runs end after planning. Workspaces awaiting a drift check expose its latest result and run ID. The fixture covers cost and AI artifact contracts in executable tests. Future cost integration needs a trusted pricesheet and plan JSON from the Linux runner. AI needs a redaction review, a model transport, and explicit opt-in.

The next parity work includes production connection RBAC, repository-wide aggregate policy results, drift ignore rules and notifications, live-provider qualification, apply-then-merge, and workspace or registry autodiscovery. Keep status receipts with the exact merged revision and record local and hosted results individually.

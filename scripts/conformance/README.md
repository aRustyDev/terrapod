# TerraPod API conformance

Run the same API cases against TerraPod beta.7 and a Cloudflare Workers candidate. Use a separate checkout with Node, Git, and Docker Compose. Install the candidate's locked dependencies before running the comparison.

```sh
git clone --depth 1 --branch v2.0.0-beta.7 https://github.com/mattrobinsonsre/terrapod.git pinned
node scripts/conformance/conformance.mjs inventory --source pinned
node scripts/conformance/conformance.mjs capture --source-dir pinned --out source.json
node scripts/conformance/conformance.mjs compare --capture source.json --candidate-dir /path/to/candidate --json result.json --markdown result.md
node --test scripts/conformance/*.test.mjs
```

The source commit is `9f90abaad84d50556ee3bcd705eb9569439b5f35`. The source fixture builds its API image and starts PostgreSQL, Redis, and private filesystem storage in a disposable Compose project. The candidate runs in Miniflare with local D1 and private R2 bindings. Each run creates synthetic credentials. Keep the candidate source and process logs in the local workspace.

## Reports

Captures contain the source revision and allowlisted response projections. Reports record the candidate digest and the expected and actual observations by case. Compare exits 0 for all pass, 1 for differences or unimplemented cases, and 2 for blocked observations or invalid input. The hosted column describes the evidence from that comparison.

## Case contract

Give each case a stable ID and link the registered methods and paths in the inventory. Both fixtures run the same case. Observe HTTP statuses and attributes that matter to callers. Compare dynamic values through their relationships to the request or a previous response. Restrict textual values to a documented enum and supply an upstream invariant before accepting a paired result. Inventory associations derived from the pinned client code are path matches. Review unresolved UI references before claiming route coverage.

## Optional client fixtures

For the pinned WebUI proxy cases, set `TERRAPOD_BFF_SOURCE_DIR` to the clean beta.7 checkout for both capture and compare. These cases invoke the pinned proxy function directly. They check forwarding and SSE keepalives through that function.

Set `TERRAPOD_FIXTURE_LISTENER_CA=1` for the local candidate listener join and heartbeat cases. This builds the candidate Go CA and creates a disposable signer and certificate. The source fixture has its own CA. Job execution and interruption recovery require a separate disposable Linux pool.

Use the [private managed fixture contract](MANAGED-FIXTURE.md) for the stock Linux OpenTofu client, unchanged listener Job execution, and interrupted apply. Its independently recorded results are in the [managed receipt](receipts/beta7-managed-local.json).

To include stock OpenTofu 1.12.4 discovery and init, pre-download the official `ghcr.io/opentofu/opentofu` image by verified digest. Set `TERRAPOD_TOFU_IMAGE` to its immutable reference for both commands. The fixture creates an isolated TLS bridge and a workspace. See [OpenTofu client adapter](TOFU-ADAPTER.md).

Set `TERRAPOD_OPENSSL_BIN` to a compatible OpenSSL executable when the system `openssl` lacks Ed25519 or certificate extensions.

## Native source fixture

Use the [native upstream fixture](NATIVE-FIXTURE.md) when the Docker daemon has insufficient storage. Export `TERRAPOD_NATIVE_FIXTURE_ROOT` to select it. The normal capture and compare commands stay the same. The stock OpenTofu Docker client still needs an already cached immutable image.

For local-provider sign-in, PKCE callback, workspace navigation, and live events in the actual pinned Next.js app, use the [browser fixture](BROWSER-FIXTURE.md).

# TerraPod registry on Cloudflare

This standalone Worker targets TerraPod `v2.0.0-beta.7` at `9f90abaad84d50556ee3bcd705eb9569439b5f35`. Use the pinned upstream handlers to settle wire-contract questions. The Worker stores metadata, upload offsets and publication decisions in D1. Artifact and staging bytes use separate private R2 buckets.

## Local verification

Run `npm ci`, `npm run typecheck`, `npm run build -- --mode development`, and `npm test` in this directory. The suite uses Miniflare with disposable D1 and R2. Qualification scripts take the URL of an isolated Worker and a protected file containing fixture credentials.

## Hosted fixture

Use a dedicated `terrapod-registry-<random-hex>` Worker and D1 database, two private buckets with the same prefix, and fresh fixture credentials. Apply the SQL under `migrations/` by explicit D1 ID. Set `TP_REGISTRY_FIXTURE` and `TP_REGISTRY_D1_ID` for a production-mode deployment. Use the merged commit as the version tag and supply the fixture-only `AUTH_TOKENS` and `GRANT_KEY` through the Cloudflare secret interface.

The default is sealed. For warming, set `TP_REGISTRY_CACHE_ONLY=false` and supply a comma-separated list of HTTPS origins in `TP_REGISTRY_UPSTREAMS`. Put OCI mirror origins on both that list and the OCI-specific `TP_REGISTRY_OCI_UPSTREAMS` list. Configure [OCI authentication and approved redirects](docs/oci-upstream-auth.md) where required. Public Galaxy archive warming also requires `https://ansible-galaxy-ng.s3.dualstack.us-east-1.amazonaws.com`. The internal transport validates each destination, and individual routes control approved redirects. For sealed qualification, deploy with `TP_REGISTRY_BLOCK_UPSTREAM=true` and omit the cache-only override. Query `registry_upstream_attempts` before and after new-client hit and miss checks. Keep the fixture private to the test principals and keep operational receipts out of the public repo.

## Integrated control plane review

- Add registry discovery keys to the existing `/.well-known/terraform.json` response alongside the established TFE and login services. Preserve the canonical and legacy paths used by stock clients and pinned runners. Keep OCI under root `/v2/`, where clients probe it independently of Terraform discovery.
- Replace the fixture principal map with the control plane's identity and runner authorization interfaces. Map owner, resource names, labels, and capability decisions on each request. Issue scoped temporary artifact grants after authorization and limit registry write and signing-key privileges. Qualify auth with user, service and runner identities independently. Enable VCS-backed module publishing only after review of the repository and credential adapter.
- Keep worker-mediated R2 grants and signed manifests in the same trust domain as the downloaded bytes. Exercise runner-side binary signature verification with the same source as the cache. Mirror credentials stay scoped to configured upstreams.
- OCI uploads use bounded requests and enforce the committed offset on retries. The existing Spectrum transfer path needs a separate review for traffic that exceeds the zone's maximum body size. Forward OCI methods, request ranges, relative locations, digests, content headers, and scoped authorization end to end. Test interrupted and resumed stock clients at the intended request and aggregate sizes. The registry fixture uses its own Worker hostname.

### OCI mirror attestation policy

Set `TP_REGISTRY_OCI_ATTESTATION_POLICIES` to a JSON object keyed by the exact HTTPS origin of a configured OCI mirror. Each entry takes `signer_identity` (exact certificate SAN), `signer_issuer` (exact OIDC issuer), and optional boolean `require_attestation`. With a signer configured, acquisition checks OCI referrers, then the bare digest tag, then the legacy `.sig` tag. This implementation verifies Sigstore v0.3 DSSE bundles with an in-toto v1 statement, a signed SHA-256 subject matching the manifest, and transparency-log and certificate-transparency evidence. An upstream with a published bundle must supply a valid match. When `require_attestation` is true, absence also prevents admission.

Migration `0024_oci_attestations.sql` records each newly admitted mirror manifest's admission result in `oci_mirror_attestations`. The root manifest or index is checked before its D1 batch publishes the digest-verified closure. Migration `0025_oci_attestation_coverage.sql` records the root that covers each child manifest. With a required publisher, every manifest GET or HEAD checks the current signer and issuer against direct or inherited evidence, including sealed reads and cached tags. Discovery shares a 40-request, 8 MiB evidence budget across the closure, with a 2 MiB limit for each bundle. An exceeded budget or unavailable evidence endpoint refuses acquisition. In warm mode a cached digest without matching evidence is requalified against fresh upstream attestations, using local digest-verified index metadata to restore child coverage. A refresh retains the previous eligible tag if verification fails. Sealed mode returns a manifest miss for ineligible content.

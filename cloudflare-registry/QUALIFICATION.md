# TerraPod beta.7 registry qualification

TerraPod `v2.0.0-beta.7` reference commit `9f90abaad84d50556ee3bcd705eb9569439b5f35`. The hosted checks used OpenTofu 1.12.4, Terraform 1.15.6, Skopeo 1.25.2, and stock npm and pip with synthetic module, provider and image data, and public sample packages warmed through the isolated registry.

| Surface | Implemented | Local evidence | Hosted evidence | Remaining |
|---|---|---|---|---|
| Module registry | Discovery, version reads, direct and staged publish, and scoped download grants | Immutable versions, expiry and replay behavior, archive and path validation | Pinned `terrapod-publish`, stock OpenTofu and Terraform installed the exact version over HTTPS. D1 digest and archive size matched. Staged upload by signed grant and archive readback passed. Unauthenticated and cross-scope requests were denied. | Main control-plane identity and VCS adapter, module interface and management coverage |
| Provider registry and mirror | Signed provider publication, registered trusted keys, scoped access, private downloads, and verified mirror acquisition | Tampered signatures and archives are refused. Canonical and legacy mirrors, allowlisted acquisitions, and bounded private ZIP `h1:` compared with Go dirhash | Stock Terraform and OpenTofu installed synthetic signed packages on darwin/arm64. Signed checksum and archive readbacks matched. | Hosted mirror qualification, upstream `h1:`, and private ZIPs outside the bounded hash implementation |
| Engine binary cache | Signed Terraform and OpenTofu pull-through and seeding, signed vendor checksum reads, partial-version lookup | Signature and tampering tests, partial resolution and sealed misses | Terraform 1.12.2 and 1.14.9, and OpenTofu 1.12.4 Linux amd64 artifacts matched their signed release checksums. Stock Terraform 1.14.9 and OpenTofu 1.12.4 also ran `init`, `plan`, `apply` and `output` in an offline Cloudflare Container. | Purge and cache administration |
| OCI | SHA-256 distribution, resumable uploads, manifest and descriptor validation, and upstream digest, tag and index mirroring with scoped Basic and Bearer authentication | Persistence across restarts, oversized aggregate, competing writes, mismatch rejection, private mount authorization, and synthetic upstream fixtures, including signed index admission and signer-policy changes | Stock Skopeo push and pull. A 256 MiB blob resumed after a Worker version change, downloaded in full, and matched its expected SHA-256. Each upload request was 8 MiB. A public GHCR tag resolved to a verified four-manifest OCI index. The Linux child and its 19,875,737-byte layer matched their descriptors. | Docker Hub pull-through under throttling, hosted public signed-image verification and abandoned session expiration |
| Package caches | PyPI, npm, Galaxy, Go proxy and checksum database, and NuGet | Digest and route tests, filtered sealed indexes, and upstream-free misses. Go verifies module sums on the client. | Stock npm, pip, Ansible Galaxy 2.22.0, Go 1.27.4 and .NET SDK 10.0.404 downloaded artifacts in fresh caches before and after sealing. Artifacts matched byte for byte and sealed misses returned 404. D1 recorded the npm registry signature for `picocolors@1.1.1` and the PyPI publish attestation for the `pypi-attestations` 0.0.31 wheel as `verified`. | PEP 658, npm publisher attestations, PyPI trust-root refresh and operator parity |

The hosted qualification uses dedicated D1 and private R2. Both R2 bucket development endpoints are disabled. Deployment uses the Worker hostname and fixture credentials. The sealed deployment explicitly denies the internal upstream transport, and the warm and sealed tests use separate client cache directories. The upstream attempt counter stayed at 8 across the initial npm, PyPI and OCI replay and at 39 across the Galaxy, Go and NuGet replay. The latter used `ansible.posix:2.1.0`, `rsc.io/quote@v1.5.2` with signed Go sums, and `Newtonsoft.Json` 13.0.3.

The earlier sealed replay used runtime `ed8f95a6fcff0a5a77705edb11b2620599c917e0` and Worker version `f8f33239-17ce-43ba-b9db-c7d0449c2e0b`. The final replay matched all nine warm artifacts, including the attested PyPI wheel and signed npm package, the three engine archives, and the verified GHCR index, child and layer. Each deliberate miss returned 404. D1 recorded 102 upstream attempts both before and after the sealed replay. Local typechecking and all 62 tests passed, including a 256 MiB resume test. [Merged runtime CI](https://github.com/aRustyDev/terrapod/actions/runs/47262481144)

Staged module archives can contain portable regular files and directories. The hosted smoke excludes macOS extended attributes and ACLs. Archives containing those extensions are refused by the validator.

Integration guidance and the transfer boundary are in [the registry README](README.md). Track remaining compatibility work in [module management](https://github.com/aRustyDev/terrapod/issues/16), [OCI conformance](https://github.com/aRustyDev/terrapod/issues/33), [package verification and operations](https://github.com/aRustyDev/terrapod/issues/32), and [engine and provider cache operations](https://github.com/aRustyDev/terrapod/issues/47).

## Hosted Container runner and OCI checks

The Linux amd64 runner used a dedicated Worker and one idle-stopping Cloudflare Container with internet access disabled. A service binding fetched signed engine releases from the sealed registry. The Container independently verified both the vendor's primary and signing fingerprints and each archive's SHA-256 before extraction. Both engines applied a local `terraform_data` plan and returned `isolated-runner`. Unauthorized calls returned 401. The registry's D1 upstream attempt counter was 102 before and after both runs. [Runner fixture and replay](runner-fixture/README.md) · [Runner CI](https://github.com/aRustyDev/terrapod/actions/runs/47265328872)

The runner Worker version was `df27820f-f9a7-444a-9092-f66cbb124e1b` at source head `16764bea`. Its private OCI image digest was `sha256:5b101f840ce870875a291c7c5a984be18cd15559117fef63426cc8fb718b1f92`.

A separate Cloudflare Worker probe against Docker Hub's anonymous `hello-world` path saw a 401 registry challenge, a 200 token exchange, and a 429 manifest response without a numeric `Retry-After`. This records throttling for that probe at test time. The probe was sealed after the check. [Docker Hub diagnostics](https://github.com/aRustyDev/terrapod/issues/123)

OCI mirror admission verifies Sigstore v0.3 DSSE evidence against the configured issuer, signing identity and exact manifest digest. D1 records signer evidence and verified index coverage. Local Miniflare checked signed-index admission with an isolated test trust root, signature and digest tampering, signer rotation, warm requalification, pinned tags and sealed reads without upstream access. The isolated registry now serves merged runtime `a48b678c` in sealed mode as Worker version `906c5489-b495-4112-926f-a3e7364a1e8e`, with the D1 attestation migrations applied. A hosted pull of a public signed image using the production trust root remains open. [OCI verification CI](https://github.com/aRustyDev/terrapod/actions/runs/47265662461) · [Public signed-image follow-up](https://github.com/aRustyDev/terrapod/issues/151)

## Reviewed increments

| Change | Pull request | Merge commit |
|---|---|---|
| Isolated registry transport and storage | [#6](https://github.com/aRustyDev/terrapod/pull/6) | `891fe531` |
| Module registry protocol | [#14](https://github.com/aRustyDev/terrapod/pull/14) | `b6b288c0` |
| Provider registry and binary seeding | [#31](https://github.com/aRustyDev/terrapod/pull/31) | `4ac83607` |
| OCI distribution and resumable uploads | [#28](https://github.com/aRustyDev/terrapod/pull/28) | `dcc632af` |
| Package cache protocols | [#29](https://github.com/aRustyDev/terrapod/pull/29) | `23538cad` |
| Module staging and stock signed providers | [#72](https://github.com/aRustyDev/terrapod/pull/72) | `cf259ae6` |
| Stock Galaxy, Go and NuGet compatibility | [#100](https://github.com/aRustyDev/terrapod/pull/100) | `878e03c1` |
| npm registry signature verification | [#101](https://github.com/aRustyDev/terrapod/pull/101) | `7049e786` |
| Signed upstream engine downloads | [#102](https://github.com/aRustyDev/terrapod/pull/102) | `943200fb` |
| OCI tag and index mirroring | [#103](https://github.com/aRustyDev/terrapod/pull/103) | `03947b41` |
| Scoped OCI upstream authentication | [#112](https://github.com/aRustyDev/terrapod/pull/112) | `d1c29443` |
| PyPI publish attestations | [#119](https://github.com/aRustyDev/terrapod/pull/119) | `ed8f95a6` |
| Strict verification across HashiCorp key renewals | [#121](https://github.com/aRustyDev/terrapod/pull/121) | `4729b049` |
| OCI upstream failure diagnostics | [#142](https://github.com/aRustyDev/terrapod/pull/142) | `b6b9c78f` |
| Offline stock Terraform and OpenTofu runner qualification | [#145](https://github.com/aRustyDev/terrapod/pull/145) | `f81b1259` |
| OCI mirror publisher attestation verification | [#149](https://github.com/aRustyDev/terrapod/pull/149) | `a48b678c` |

The hosted PyPI attestation is from a GitHub Actions publisher. The Sigstore TUF root used to authenticate the pinned verification material expires on April 22, 2027. Additional publisher fixtures, root refresh and backfill are tracked in [#122](https://github.com/aRustyDev/terrapod/issues/122). Docker Hub diagnostics are tracked in [#123](https://github.com/aRustyDev/terrapod/issues/123). Authenticated redirect cache headers are tracked in [#114](https://github.com/aRustyDev/terrapod/issues/114).

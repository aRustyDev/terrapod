# Pinned browser state download

This optional case runs independently of the default 22 cases. It stages a unique synthetic state version, downloads it through the pinned WebUI, and compares the saved filename and exact bytes. The local candidate fixture runs the Go transfer gateway and Miniflare with D1 and private R2. It copies candidate source and locks before building and issues fresh synthetic credentials on every run.

Prepare the [native upstream runtime](../NATIVE-FIXTURE.md) and a separate writable [pinned browser build](../BROWSER-FIXTURE.md). The candidate directory must contain `src`, `migrations`, `transfer`, `broker`, `test/configuration-gateway-worker.ts`, the package manifest and lock, and installed Miniflare and esbuild. The gateway build needs Go and the dependencies already in its local module cache. Each fixture uses a private build cache, with Go downloads disabled.

```sh
TERRAPOD_NATIVE_FIXTURE_ROOT=/path/to/private-native-root \
TERRAPOD_PINNED_SOURCE=/path/to/clean-pinned-checkout \
TERRAPOD_STATE_CANDIDATE=/path/to/candidate/cloudflare-poc \
TERRAPOD_BROWSER_BUILD=/path/to/private-browser-build \
TERRAPOD_BROWSER_EXECUTABLE=/path/to/chromium \
TERRAPOD_STATE_GATEWAY=1 node scripts/conformance/state/paired.mjs
```

The probe runs the two fixtures sequentially and closes each before proceeding. Its JSON reports fixture fingerprints and allowlisted observations. Exit 0 means both fixtures met the assertions. Exit 1 means the candidate returned an observation that failed them. Exit 2 means that a fixture or the required upstream observation could not be established. Run `node --test scripts/conformance/state-security.test.mjs` to verify that a signed upload URL at an unapproved origin is rejected before use.

[Local receipt](../receipts/beta7-state-download-local.json)

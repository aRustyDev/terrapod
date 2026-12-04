# OpenTofu client adapter

The two optional cases require a stock OpenTofu 1.12.4 executable and are blocked unless their named fixture capabilities are available. Add the exported cases from `tofu-cases.mjs` to the runner's case registry. `opentofu.discovery-init` requires `opentofuInit`; `opentofu.managed-speculative-plan` requires `opentofuManagedPlan`. The fixture must expose:

```js
{
  origin: 'http://127.0.0.1:18000',
  adminToken: '<fixture token>',
  capabilities: { opentofuInit: true, opentofuManagedPlan: true },
  opentofu: {
    binary: '/absolute/path/to/stock/tofu',
    sha256: '<64 lowercase hex digits for the approved 1.12.4 binary>',
    origin: 'https://localhost:18443',
    hostname: 'localhost:18443',
    workspace: 'preseeded-workspace',
    caFile: '/absolute/path/to/trusted-ca.pem', // optional
    managedExecutor: 'linux-private-outbound' // required for plan
  }
}
```

The hostname must match the authority in `opentofu.origin`, including any port. The workspace must already exist, be accessible to the token, and be configured for remote managed execution. The adapter is responsible for using an isolated test environment and asserting that its managed executor really runs in the approved Linux outbound-only private pool; the string is an assertion, not a verification of that infrastructure. Do not advertise the managed capability until this is established. No native executor is started by the driver. The OpenTofu CLI itself runs on the conformance host.

The binary digest is supplied by the trusted adapter; obtain and verify it independently against the approved stock release before advertising the capability. The driver additionally checks `version -json`, uses a temporary HOME and provider-free configuration, bounds and discards process output, and removes the directory after each case. Neither credentials nor raw process output enter reports. A successful managed case requires the stock client to report a remote plan; it does not establish broader executor or hosted-service coverage. Local init requires a reachable HTTPS service with a trusted certificate; `caFile` can provide a test CA for an isolated bridge.

## Optional local TLS bridge

`addTofuInit(fixture, { binary, sha256 })` in `tofu-fixture.mjs` accepts a running loopback HTTP fixture. It provisions a uniquely named workspace, creates a temporary self-signed localhost certificate, forwards streaming HTTP over a random loopback TLS port, sets forwarded protocol and host headers, and returns a wrapped fixture with `opentofuInit` enabled. Closing it disposes the bridge, key, certificate, and underlying fixture. The binary digest must be provided independently as above. The bridge does not advertise a managed-plan capability.

Set `TERRAPOD_TOFU_IMAGE` for the checked-in CLI's capture and compare commands. Use a locally cached immutable OpenTofu image at `ghcr.io/opentofu/opentofu@sha256:…`. Its Linux client can use the fixture CA via `SSL_CERT_FILE`. The bridge connects through `host.docker.internal`, which must resolve to the host from Docker. The macOS stock binary rejected the fixture CA during a local smoke check. The Docker adapter ran stock 1.12.4 init against the Worker through the bridge.

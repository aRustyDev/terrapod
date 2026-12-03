# Pinned Vault/OpenBao compatibility assessment

Assessment target: Terrapod upstream source commit `9f90abaad84d50556ee3bcd705eb9569439b5f35`. This is an independent source assessment and an OpenBao API smoke test, not an end-to-end Terrapod integration test. HashiCorp Vault was not exercised. No claim is made that an OpenBao instance can be replaced by a different storage system without reproducing these behaviors.

## Source behavior

- `services/terrapod/services/vault_client.py` (`read_secret_response`) reads KV v2 using `GET /v1/{mount}/data/{path}` without a version parameter and unwraps `data.data`; dynamic reads return the response `data` and lease envelope. Thus a KV reference reads the current version at resolution time, not a version pinned when the run was created.
- `services/terrapod/services/vault_source_service.py` (`resolve_vault_delivery`, `_read_identity`) groups references to the same instance, engine, mount, path, method and request data into one read per resolution. Fields of a dynamic credential from one group come from the same issuance. Different identities and separate phase resolutions can mint distinct credentials; do not cache a dynamic read globally or assume plan and apply share a lease.
- Lease metadata includes duration, renewability and an expiry estimate. The resolver collects lease IDs only when instance `revoke_leases` is enabled. `services/terrapod/api/routers/runs.py` records the successful claim's leases by run and phase; `services/terrapod/services/vault_lease_service.py` supports plan, apply and configure records. This is source evidence, not a test of phase orchestration.
- Revocation is optional and best effort. The reconciler watches for the phase Job to end, including an explicit terminal condition when available, and asynchronously calls `PUT /v1/sys/leases/revoke`. A result POST alone is not job completion. Failed claims, lost records, disabled revocation and unsuccessful revocation leave credentials to expire by TTL. Source comments note an old-listener/job-name reconstruction edge case during upgrade. No dynamic-secret lease renewal path was found in these Vault services; renewable metadata is not itself renewal. Authentication token caching is separate.

## Local OpenBao evidence

On OpenBao v2.7.3, `cloudflare-poc/test/openbao-compat.py` passed using a disposable in-memory dev server bound to loopback, a randomly generated root token and a local PKI engine. It wrote two KV v2 versions and observed the second on an unversioned GET with no lease. Three PKI issuances (`generate_lease=true`, five-second TTL) returned distinct lease IDs; revoking one left another lookup valid, and an unrevised lease disappeared after its TTL. The process was stopped afterwards. Run with `BAO_BIN=/path/to/bao python3 cloudflare-poc/test/openbao-compat.py`; loopback socket access is required. The script contains no retained credentials.

This confirms the server-side primitives only. It does not prove Terrapod invokes them correctly, test terminal-job detection, Redis/scheduler failures, production auth, network/TLS, or interoperability with HashiCorp Vault. PKI is a local fixture, not proof of any external database or cloud secrets engine. A second local smoke run checked the server's HTTP 400 invalid-lease response for both revocation and TTL expiry. The checked-in script's broader acceptance check is tracked in issue #18.

## Pinned upstream tests

A focused Python 3.14 run of `test_vault_client_lease.py`, `test_vault_client_revoke.py`, `test_vault_source_service.py`, and `test_vault_lease_service.py` reported 75 passed and one failed. The job-name reconstruction case hit a missing transitive dependency in the temporary test environment. The suite used mock services. Full reconciliation against live backing services and a separate HashiCorp Vault runtime run remain outstanding.

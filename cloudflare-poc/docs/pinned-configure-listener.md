# Beta.7 listener for Ansible configure

The listener source is pinned to [TerraPod v2.0.0-beta.7 at 9f90aba](https://github.com/mattrobinsonsre/terrapod/tree/9f90abaad84d50556ee3bcd705eb9569439b5f35). The stock listener receives a configure assignment, asks for the attempt lease, starts a Kubernetes Job, and reports its name. The Job fetches the pinned SOPS credentials from the control plane. The listener's Job-owned Secret contains the attempt token.

## Configure-only pool

1. Apply migration `0036_configure_listener_pools.sql` before deploying the control Worker. Supply the existing listener CA binding with a fixture-issued CA and enable `ANSIBLE_CONFIGURE_ENABLED` on the dedicated control installation.
2. Create a pool through the agent-pool API with `configure-only` set to `true`. Provision a stock beta.7 listener in the same Kubernetes namespace using a new pool join token and a trusted control API origin.
3. Build `cloudflare-poc/ansible-runner/Dockerfile` with the `kubernetes` target and configure that image as the listener's runner image. Use the upstream pod security settings with UID and GID 1000 and keep the control API origin reachable from the pool. Private writable storage for the Job is provided by its Kubernetes pod.
4. Submit a configure run with `execution: "private"`, `agent-pool-id` pointing to the configure-only pool, and the exact configure secret version. The configure run carries its pool independently of the workspace's Terraform pool assignments.

The pinned listener uses the `run-` ID envelope with a configure phase. Pooled Jobs use the equivalent `cfg-` ID and a configure lease directly. The hosted Container image continues using the default Docker stage.

## Rollback

When disabling configure on the current Worker, configure-only listeners stop receiving work. Before rolling back to a Worker from before migration 0036, stop the configure-only listeners, revoke their identities, and cancel every queued or running pooled configure job. Wait for each workspace lock to release. The previous native private claim does not distinguish pooled configure rows.

## Disposable qualification

The listener pool workflow uses a fresh kind cluster on an ephemeral Linux VM, an HTTPS control fixture bound only to the cluster's private bridge, D1 and R2 emulation, a test CA, and real SOPS and Ansible. Its metadata receipt covers the exact pinned listener, Job execution, D1 delivery binding, canceled and expired leases, and canary scans of listener logs, Job logs, and audit rows.

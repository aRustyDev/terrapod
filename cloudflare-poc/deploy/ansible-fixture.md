# Isolated Ansible configure fixture

Use `poc-ansible-fixture` with a fresh `TP_SOPS_FIXTURE_PREFIX` matching
`terrapod-sops-` followed by 8–20 lowercase hexadecimal characters and the
existing workers.dev account label in `TP_SOPS_FIXTURE_SUBDOMAIN`. This mode
uses dedicated D1, private R2, queues, a SOPS broker, and an Ansible configure
Container. Give each deployment its own fixture prefix.

Follow the resource creation, migration, secret handling and cleanup guidance in
[sops-fixture.md](sops-fixture.md), replacing the mode with
`poc-ansible-fixture`. Add independent random `CONFIGURE_RUNNER_TOKEN` and
`CONFIGURE_LISTENER_TOKEN` values to the control secrets JSON; supply the same
runner token to compute. Use a fresh broker encryption root. Deploy broker and
compute before control, and apply all checkout D1 migrations. The control mode
sets the private lease to 20 seconds for the negative test.

Install `ansible-vault` and set `TP_SOPS_BIN` to a local SOPS binary. Run
`node test/hosted-configure.mjs <private-control-secrets-json>` from
`cloudflare-poc`. It creates random synthetic credentials, encrypts them to the
fixture's age recipient, creates a labeled Ansible Vault value, rotates the
same secret name and verifies the original version in a real hosted run. It
also checks plan/apply secret bindings are rejected and verifies cancellation
and expiry through HTTPS private claims. The receipt contains only IDs and
statuses. Audit the dedicated D1 records separately for the expected deliveries.

Optionally set `TP_CONFIGURE_PRIVATE_IMAGE` to the locally built Ansible runner
image to run one additional private execution using `docker run --rm` without
published ports. Tokens are supplied in the child environment, not command-line
arguments. Remove the isolated resources after collecting evidence as described
in the SOPS fixture runbook.

The outbound runner uses the native configure claim API. The pinned upstream
listener uses a different run assignment and credential transport. Review
that adapter before enabling configure work on existing listener pools.

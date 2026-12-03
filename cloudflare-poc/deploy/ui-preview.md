# Isolated TerraPod UI preview

Use `--mode ui-fixture` with a fresh `TP_FIXTURE_PREFIX=terrapod-ui-<8–12 lowercase hex digits>` and the account's `TP_WORKERS_SUBDOMAIN`. The browser uses the `-web` Worker. The test runner and seed script use the separately named `-control` Worker. The broker and compute Workers use private bindings.

1. Run `node deploy/create-fixture-secrets.mjs "$fixture_dir"` and `node deploy/ui-fixture.mjs prepare "$fixture_dir"` in `cloudflare-poc/`. Keep this directory outside the repository.
2. Start `node deploy/ui-keycloak-proxy.mjs` and give its loopback listener an HTTPS origin for the test. Run the disposable Keycloak image with the generated `realm.json` mounted at `/opt/keycloak/data/import/terrapod-ui-realm.json`. Bind the image to `127.0.0.1:18789:8080`, and start it with `start-dev --import-realm --hostname "$issuer_origin" --proxy-headers xforwarded`. The public proxy serves the test realm's OIDC endpoints and the sign-in page's assets.
3. Run `node deploy/ui-fixture.mjs oidc "$fixture_dir" "$issuer_origin"`. Deploy the broker and compute from their directories with `cf deploy --mode ui-fixture --secrets-file` and their generated JSON. Deploy the control Worker with `control-oidc.json`, then apply `cloudflare-poc/migrations/` to this fixture's D1 database. Deploy the UI adapter from `cloudflare-poc/ui/`.
4. Create `configuration.tar.gz` in the fixture directory with a single `main.tf` declaring `resource "terraform_data" "preview" { input = "isolated TerraPod UI" }`. Run `node deploy/ui-fixture.mjs seed "$fixture_dir"` to upload the archive and a known state version to the fixture workspace.
5. Install the E2E project's locked dependencies and Chromium. Run `node e2e/terrapod-ui-preview.mjs "$fixture_dir"` from the repository root. The test signs in as both fixture users, grants their workspace capabilities, downloads state, queues a run, checks the plan log, and verifies approval.

Keep Keycloak reachable during the preview window. After it ends, stop the tunnel and disposable Keycloak container and remove resources bearing that exact fixture prefix.

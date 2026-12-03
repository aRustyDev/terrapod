# Upstream UI on Workers

This adapter builds the `web/` directory from TerraPod v2.0.0-beta.7, commit `9f90abaad84d50556ee3bcd705eb9569439b5f35`. `prepare.sh` verifies the codeload archive SHA-256 before extracting it, disables the Node-only standalone output and the Node HTTP metrics listener in the scratch copy, installs the pinned lockfile with Next 16.4.5 and vinext 1.4.7, and places the build in the ignored `build/web` directory. An already downloaded identical archive can be passed with `TERRAPOD_ARCHIVE=/absolute/path`.

Use Node 26.12 or newer. From this directory:

```sh
./prepare.sh
node --test routes.test.mjs
cd build/web
export TP_FIXTURE_PREFIX=terrapod-ui-01234567
npx vinext check
npx vite build --mode fixture
npx cf deploy --mode fixture --prebuilt --no-provision
```

Choose a new random 8–12 hex suffix for each isolated fixture. The Worker is named `$TP_FIXTURE_PREFIX-web` and binds `$TP_FIXTURE_PREFIX-control`; the control Worker must already exist and its public URL must point at the web Worker's workers.dev origin. Configure the control stack with that same prefix and public origin before testing login. Do not deploy over an existing stack. This deployment command does not create the control Worker or provision its resources.

The Worker passes API, Terraform discovery/OAuth, registry and CLI login requests to the control binding, preserving the original URL, method, headers, streaming body, status, cookies and redirects. Browser pages, including ordinary `/login` and `/auth/callback`, use vinext SSR. Workers Static Assets serves compiled `_next/static` assets; page requests run through the Worker. The upstream config contains storage rewrites, but the entrypoint intercepts all `/api` requests before those rewrites.

The upstream Node metrics listener is disabled in the Workers build; Workers-native observability is tracked in [issue #51](https://github.com/aRustyDev/terrapod/issues/51).

# Pinned WebUI browser cases

The browser cases add local-provider sign-in, PKCE callback, workspace navigation, and workspace event reconnection to the API suite. They run the pinned Next.js app and Playwright against a fresh Chrome profile. The API relay listens on loopback and can interrupt only the fixture's open event stream. No browser context or authentication state is persisted.

Start with the native upstream fixture. Prepare the pinned browser build in a separate directory.

```sh
export TERRAPOD_BROWSER_BUILD="$(mktemp -d)"
export PLAYWRIGHT_BROWSERS_PATH="$TERRAPOD_BROWSER_BUILD/browsers"
pin=9f90abaad84d50556ee3bcd705eb9569439b5f35
(
  set -eu
  test "$(git -C "$PINNED_SOURCE" rev-parse HEAD)" = "$pin"
  git -C "$PINNED_SOURCE" archive --format=tar --output="$TERRAPOD_BROWSER_BUILD/web.tar" "$pin" web e2e
  tar -xf "$TERRAPOD_BROWSER_BUILD/web.tar" -C "$TERRAPOD_BROWSER_BUILD"
  npm ci --prefix "$TERRAPOD_BROWSER_BUILD/web" --cache "$TERRAPOD_BROWSER_BUILD/npm-cache"
  npm ci --prefix "$TERRAPOD_BROWSER_BUILD/e2e" --cache "$TERRAPOD_BROWSER_BUILD/npm-cache"
  node "$TERRAPOD_BROWSER_BUILD/e2e/node_modules/@playwright/test/cli.js" install chromium
  printf '%s\n' "$pin" > "$TERRAPOD_BROWSER_BUILD/terrapod-source-revision"
)
```

An existing approved Chromium executable can also be selected with `TERRAPOD_BROWSER_EXECUTABLE`. Use the same case selection on both capture and compare. Setting `TERRAPOD_BROWSER_BUILD` adds these cases to the inventory.

```sh
browser_cases=browser.local-login,browser.workspace-navigation,browser.workspace-event-reconnect,browser.pkce-callback
node scripts/conformance/conformance.mjs capture --source-dir "$PINNED_SOURCE" --case "$browser_cases" --out browser-source.json
node scripts/conformance/conformance.mjs compare --capture browser-source.json --candidate-dir "$CANDIDATE_SOURCE" --case "$browser_cases" --json browser-report.json --markdown browser-report.md
```

Sign-in and callback use the pinned local provider and real session exchange. Navigation and event checks establish a source session with the synthetic local account and use the candidate fixture token to probe the candidate after sign-in. The navigation case verifies a visible seeded workspace and detail navigation. The event case verifies an update from a separate actor, interrupts the actual stream, and verifies reconnection and another update on the already loaded page.

The callback is blocked on a fixture that supplies no synthetic browser identity.

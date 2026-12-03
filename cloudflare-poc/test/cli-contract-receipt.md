# Stock CLI contract receipt

Candidate base: `fd4ca31d3440ae7eff65e8cf4e46a86be3ecdd51` (sanitized candidate baseline). Tested locally on 2026-12-03 with Terraform 1.15.6 and OpenTofu 1.12.4, each used both as the client and as its remote local runner. The fixture uses isolated Miniflare, loopback HTTP, ephemeral credentials and storage. It is not a hosted deployment certification. The contract families were compared with the pinned `scripts/cli-contract` reference.

Set `TP_TOFU_BIN` and `TP_TERRAFORM_BIN` to the absolute paths of those stock binaries. From the repository root:

```sh
node --test --test-name-pattern='stock (OpenTofu|Terraform)' cloudflare-poc/test/control.test.mjs
TP_QUALIFY_OUTPUT=1 node --test --test-name-pattern='state-version output qualification' cloudflare-poc/test/control.test.mjs
```

The first command passed four tests and skipped two output qualification tests. For each binary, local cloud execution covered init, apply, state pull, state list, state push, and reading the pushed marker back. Remote execution covered init, plan, auto-approved apply, interactive approval and saved-plan apply, checking resulting state after each apply.

The second command failed both qualification tests: `output -json` exited 1 with `could not read state version outputs: resource not found`. The opt-in test asserts the expected output value; it is not an expected-failure assertion. It must pass before claiming this contract is supported.

This receipt does not establish stock CLI lock, force-unlock, import, sensitive output, discovery/login, registry, multi-workspace, or hosted ingress compatibility. No broad CLI compatibility certification is claimed.

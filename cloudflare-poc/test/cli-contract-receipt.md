# Stock CLI contract receipt

Stock Terraform 1.15.6 and OpenTofu 1.12.4 ran as clients and as their matching local runner binaries. The isolated fixture uses Miniflare, loopback HTTP, disposable credentials, and private state. The reference is TerraPod `v2.0.0-beta.7` at `9f90abaad84d50556ee3bcd705eb9569439b5f35`.

| Contract family | Local result for both binaries |
| --- | --- |
| Cloud backend state | Init, apply, state pull/list/push, and readback passed. |
| Remote runs | Speculative plan, auto-approved apply, interactive approval, and saved-plan apply passed with matching runner binaries. |
| Import and locks | Built-in resource import and state list passed. Both clients refused to plan while locked and resumed after administrator force-unlock with the CLI-reported ID. |
| State-version outputs | `output -json` passed with public and sensitive values. The test observed collection and sensitive detail calls and asserted zero full-state fallback calls. |

Set `TP_TOFU_BIN` and `TP_TERRAFORM_BIN` to the absolute paths of the pinned binaries. Run from the repository root.

```sh
TP_QUALIFY_OUTPUT=1 node --test --test-name-pattern='stock (OpenTofu|Terraform)|output collection and reveal' cloudflare-poc/test/control.test.mjs
node --test cloudflare-poc/test/state-output-stream.test.mjs
```

The outputs fixture also checks the metadata/reveal permission split, exact numeric lexemes, large unrelated state content, and corrupt or truncated envelopes. The original output failure was reproduced on `e722d3b` before the fix. [Output PR #104](https://github.com/aRustyDev/terrapod/pull/104)

**Terraform certification remains open.** Hosted Linux pools, dedicated transfer ingress, stock login, and the other hosted contract cases still need evidence. Terraform certification stays independent of the OpenTofu-first MVP. [Hosted transfer qualification](https://github.com/aRustyDev/terrapod/issues/85)

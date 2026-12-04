# Beta.7 local comparison

The [sanitized receipt](beta7-local.json) covers 22 cases. It records 16 passes, three failures, one unimplemented case, and two blocked cases. Run the same case inventory through capture and compare using the [native source fixture](../NATIVE-FIXTURE.md) and the optional OpenTofu and listener settings in the [suite README](../README.md).

| Case | Disposition |
| --- | --- |
| workspace.malformed-create | [#25](https://github.com/aRustyDev/terrapod/issues/25) |
| listener.join-token | [#26](https://github.com/aRustyDev/terrapod/issues/26) |
| listener.join-heartbeat | [#43](https://github.com/aRustyDev/terrapod/issues/43) |
| bff.sse | [#111](https://github.com/aRustyDev/terrapod/issues/111) |
| opentofu.managed-speculative-plan | [#30](https://github.com/aRustyDev/terrapod/issues/30) |
| listener.job-stop-recovery | [#30](https://github.com/aRustyDev/terrapod/issues/30) |

The receipt carries the exact source commit and candidate digest. The native source runtime used PostgreSQL 16.11, Redis 7.4.7, Python 3.14, and the pinned service lock. Stock OpenTofu 1.12.4 ran from its cached immutable registry image. Both fixtures were local and disposable.

## Pinned browser

The [optional browser receipt](beta7-browser-local.json) verified four workflows on the pinned upstream. Candidate provider discovery returned 401 in the sign-in case. The native workspace list and workspace event stream returned 404. The paired callback needs a candidate fixture identity. [Browser fixture guide](../BROWSER-FIXTURE.md) · [Sign-in issue #117](https://github.com/aRustyDev/terrapod/issues/117) · [Workspace issue #124](https://github.com/aRustyDev/terrapod/issues/124)

The [state download receipt](beta7-state-download-local.json) recorded HTTP 200, `state-4.json`, and an exact synthetic byte match on each side. The state fixture uses a separate candidate snapshot that adds the Go gateway and broker. [State fixture guide](../state/README.md)

## Managed execution

The [managed receipt](beta7-managed-local.json) records stock OpenTofu 1.12.4 init and remote plan on both fixtures with the unchanged listener. Both Jobs completed. Both interrupted-apply fixtures verified the exact reviewed replacement and resumed commit. They returned different terminal statuses and state pointers after cancellation. [Managed fixture contract](../MANAGED-FIXTURE.md) · [Plan status issue #157](https://github.com/aRustyDev/terrapod/issues/157) · [State relationship issue #159](https://github.com/aRustyDev/terrapod/issues/159) · [Interrupted-apply issue #160](https://github.com/aRustyDev/terrapod/issues/160)

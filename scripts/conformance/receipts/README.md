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

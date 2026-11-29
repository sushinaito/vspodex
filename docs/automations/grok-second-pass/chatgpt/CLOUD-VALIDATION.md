# What the cloud reviewer tests establish

The reviewer combines a database-backed work queue, a scoped transport and image inspection. Each needs different evidence. The [native MCP design](NATIVE-MCP.md) describes the proposed integration.

| Component | Evidence from this project | What still needs a deployment test |
| --- | --- | --- |
| Work queue and scoped writes | Local PostgreSQL fixtures exercised concurrent claims, revocation, request accounting and restricted roles. | Verify the installed role and transport in the selected environment. |
| Runtime package | A credential-free cloud diagnostic transferred the package and checked its manifest. | Check that a scheduled task receives the expected environment and loads the pinned files. |
| Visual evidence | A browser pilot displayed a historical public thumbnail. A separate environment could not establish playback. | Inspect a current scoped stream and confirm that the coverage record represents what the reviewer actually saw. |
| Delivery | Local tests covered event delivery, interruption, duplicate handling and byte limits. | Observe an ordinary scheduled run from pickup through completion with its actual quota counters. |

A valid file hash answers a source-integrity question. A successful thumbnail fetch answers an availability question. Neither establishes which people are playing in the live broadcast. The reviewer preserves an unresolved outcome when the source is ambiguous or playback is unavailable.

Count attempts and bytes independently. A limit on the size of an artifact saved to disk does not bound browser traffic, and an HTTP response limit does not bound database egress. Measure each at its own boundary before enabling a recurring job. The [quota model](HTTPS-QUOTA.md) describes the separate budgets.

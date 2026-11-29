# Stream review automations

These files document scheduled and event-driven reviewers developed for VspoDex. A scheduled reviewer checks streams across a time window. A batch reviewer handles a bounded group of streams when their status changes. Both paths verify collaborator identities before proposing or applying a correction.

| Area | Start here |
| --- | --- |
| Review scope and batch ownership | [Scheduled prompt](SWEEP.md), [batch prompt](BATCH-LIVE.md), [batching design](BATCHING.md) |
| Identity and evidence | [Identity verification](IDENTITY-VERIFICATION.md), [name evidence](NAME-EVIDENCE.md), [participant evidence](evidence/WORKFLOW.md) |
| Permissions and corrections | [Correction connection](CORRECTION-CONNECTION.md), [database role](../../../scripts/db/roles/grok_second_pass_role.sql), [event-safety migration](../../../packages/db/migrations/0063_review_event_safety.sql) |
| Coordination and reliability | [Shared findings](DAILY-SYNC.md), [coverage and failure handling](RELIABILITY.md) |
| Runtime variants | [D1 protocol](d1/README.md), [PostgreSQL protocol](postgres/README.md), [cloud reviewer](chatgpt/README.md) |

A correction checks that the target still has the state the reviewer observed. Team-event writes attach the parent and its members together. A lock conflict, stale identity or exhausted budget defers the correction.

Reviewers can share a finding while its evidence is fresh. Each write still requires a scoped identity check and current revision. The shared log deduplicates delivery and limits the number of reads and posts.

Dated prompt files and release bundles describe particular versions of the reviewer. For the site's current architecture, see the [project overview](../../../README.md).

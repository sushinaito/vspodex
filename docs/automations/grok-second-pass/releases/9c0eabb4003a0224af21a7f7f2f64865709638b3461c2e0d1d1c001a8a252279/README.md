# PostgreSQL HTTPS reviewer runtime

This is the source of a separate immutable runtime with protocol
`tsukimi-review-runtime/postgres-https-v1`. It preserves the frozen Cursor
editorial/evidence policy while sending typed operations over HTTPS to the
existing Render backend, which uses the existing restricted PostgreSQL roles.
It does not activate production, migrate product data to D1, create a service,
or replace the retained `tsukimi-review-runtime/v1` bundle.

Read [OPERATIONS.md](./OPERATIONS.md), [SCHEMA.json](./SCHEMA.json), the
appropriate [SWEEP.md](./SWEEP.md) or [BATCH-LIVE.md](./BATCH-LIVE.md), and the
[transport replacement record](./TRANSPORT-PARITY.md). All client and evidence
files must come from the same verified immutable bundle. The capture-frame,
coverage and daily-sync helpers retain their frozen bytes and semantics.

Preserve full sweeps at 09:00, 12:00, 15:00, 18:00, 20:00, 21:00, 22:00 and
23:00 Asia/Tokyo, including nights/weekends and far-future schedules. A distinct
30-minute pickup task makes at most 48 ordinary pickups/day and claims at most
24 batches/day of 64 IDs, with the existing two-round/30-minute lease limits.
Do not add catch-up full sweeps, auto-approval, an extra provider model, or a
second service. Scheduled and batch tasks have separate private environments,
URL/token pairs and role credentials; raw database credentials stay server-side.

Use the driver's pinned runtime directory and manifest hash in each task.
Content hashes prove the package; they do not prove unattended scheduling,
environment retention, network access, usable browser/vision, or review success.
Those finite acceptance and release gates remain in
[the cloud validation receipt](../chatgpt/CLOUD-VALIDATION.md).

Quota impact: assembling and checking these local files has no hosted impact.
Activation is bounded by durable UTC-day admission and exact response-byte
charging: scheduled 1,024 requests/8 MiB, batch 1,536 requests/4 MiB; at most two
existing restricted PostgreSQL connections. Research/provider/GitHub/notification
budgets remain unchanged. See the migration quota assessment for headroom,
deployment cost and actual usage; no savings or production status is asserted
by this package.

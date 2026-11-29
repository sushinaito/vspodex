# Reviewer Twitch live destinations

The September 14, 2026 source change removes the blanket worker-only write restriction.
The repair was installed in all nine Cursor reviewers on September 14; Grok's
capability wording was also saved in its existing routine. Source changes alone
do not update running automations.
Install the matching complete LIVE/SWEEP/GROK-BOT prompt; do not append the old
worker-only patch. BATCH-LIVE is generated for the separate inactive experiment.

Cursor's existing external_stream INSERT/UPDATE grants support the reviewed
[twitch-live-upsert.sql](./twitch-live-upsert.sql) statement embedded in its
prompts. No migration or worker deployment is needed for this prompt change.
The existing batch role still requires its active lease and claimed host scope.
Grok's named correction connection gains `review_twitch_live` through migration
0077 and the matching worker release; see [connection rollout](CORRECTION-CONNECTION.md).
The first prompt-only repair below did not include this capability. Require its
actual `twitch_live` capability before attempting the new operation.

Use verified broadcaster ID/login, actual broadcast ID, start and observation
for a current live broadcast. Channel playback does not need an archive. Preserve
matching primary/secondary identity slots and provenance; compare target revisions,
reject newer observations, and reuse an already-correct live page. A later VOD
must match broadcast/broadcaster IDs, never a guessed timestamp or numeric length.
The worker retains background discovery/archive reconciliation, not exclusive
permission to create current live destinations.

The separate watch-page change released in #1130 checks known scheduled YouTube
video IDs during the existing refresh request. It does not discover Twitch IDs
or replace this reviewer write. Both use the existing external_stream readers.

## Prompt-only repair quota impact

- Meters: existing reviewer input, Supabase query/results/writes, existing CI.
- Expected delta: zero additional scheduled runs or platform fetch allowance;
  retain three research calls/person/run and reuse evidence across hosts. One
  conditional upsert and a projected readback per missing verified broadcast;
  skip already-correct destinations. The upsert returns three short fields
  (<256 bytes for the bounded UUID/numeric IDs); budget <=1 KiB for its compact
  target/readback state per attempted repair (100 repairs ~0.1 MiB payload,
  excluding transport). No table export, schema change, worker deploy or new
  always-on polling. Current billed headroom/net savings are not remeasured.
- Guard/measurement: indexed person/host/video predicates, fresh evidence <=5m,
  optimistic target revision, unique platform/video key, start-anchored expiry,
  local SQL and rendered-chip query regression tests; record prompt byte delta
  and actual dashboard save verification in the installation record.

## Verification and installation status — September 14

Local verification passes 22 SQL/web-reader cases plus six prompt consistency
and batch-generation checks. The SQL is executed directly against PGlite and
then through the existing chip, refresh-snapshot and multiview readers, including
secondary Twitch slots, missing VODs, old archives, duplicate detections, changed
revisions, deleted targets, newer observations and the existing reviewer grants.
Web typecheck passes. This is not a hosted Cursor model-behavior trial.

PR #1126 merged to staging
at 11:54 UTC after the full hosted CI passed (6m30s). Following explicit owner
approval, the existing webhook and all eight scheduled Cursor prompts were
saved and exact-text verified after reload, with every reviewer still enabled:

| Reviewer | Verified at (UTC, September 14) |
| --- | --- |
| grok-second-pass-hook | 11:49:39 |
| grok-2000 | 11:56:13 |
| grok-2300 | 11:57:53 |
| grok-2200 | 11:58:35 |
| grok-2100 | 11:58:41 |
| grok-1800 | 11:58:46 |
| grok-1500 | 11:59:08 |
| grok-1200 | 11:59:17 |
| grok-0900 | 11:59:23 |

Only the Twitch section and its old worker-only cross-reference were replaced
in each installed prompt, preserving other live instructions. Schedules, models,
repository selections, connections and grants were not changed. Batching stays
disabled; BATCH-LIVE was not installed. No worker deployment was performed.

Grok Bot reported its existing routine update saved at 11:54:52 UTC, with
`CRON_TZ=Asia/Tokyo 30 0-1,8-23 * * *` still active. At that time its correction
connection lacked an external-stream write tool; that first wording recorded
that specific gap instead of calling a verified live chip fully repaired.
At 12:04:24 UTC it returned the saved Twitch section's SHA-256 and byte length;
both matched the source after LF normalization and trimming: 2,856 UTF-8 bytes,
`debcefe40b791888d57c134a2f04bda8e532e0dc6e8f438794623e860039efb3`.
This check did not start a review or query production.

The user’s separate Cursor follow-up already repaired naohiro21, rrmy7 and Akami
Karubi; this task did not repeat those production writes. The saved-prompt
readbacks and local SQL/web-reader tests do not prove a subsequent hosted
Cursor model run has followed the new instructions.

Measured source UTF-8 delta/run: LIVE +4,743 bytes, SWEEP +4,790, GROK-BOT +324;
BATCH-LIVE +4,743 (still inactive). At eight Cursor sweeps, 18 Grok sweeps and H
hooks, input grows by 44,152 + 4,743 × H bytes/day; at the historical H=22,
148,498 bytes/day. These are prompt bytes, not tokens or measured billed usage.

## Grok live-page writer installation

Migration 0077 and production release #1130 close the earlier Grok capability
gap. The existing worker became live at 12:50:25 UTC; the actual Grok connection
returned twitch_live=true and used review_twitch_live for fresh naohiro21
evidence. It correctly reused the existing live destination with changed:0,
verified through the native reader. This was not a new production insertion.

Grok reported the new Twitch section as 3,478 UTF-8 bytes (LF/trim), SHA-256
9be6a70e05002e80f768e3e5bcbe6a98949477b70b108d9b4461f8b80ccacb22. All four related
capability passages also appear in the routine panel. Active/:30 cron, helper
and batching-disabled state are preserved. See the
[connection receipt and quota bounds](CORRECTION-CONNECTION.md). This adds 778
prompt bytes/run and about 1.9 KiB per schema list; shared tool ceilings and
platform research allowances do not increase.

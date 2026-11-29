# Cursor go-live batching experiment

Production was explicitly activated September 15 JST after the hosted synthetic
trial and a real production canary. See the [rollout receipt and rollback
instructions](production/ROLLOUT-2026-09-15.md). New installations still default
off; source merges do not activate them.

Migration 0074 creates a private queue, disabled capture triggers and a NOLOGIN
reviewer role. The worker flag defaults off. The production URL, key, prompt and
scheduled reviewers stay unchanged. A source merge installs none of these.

## Behavior and bounds

- Visible live inserts/transitions record a signal. Ordinary metadata refreshes
  and repeated live transitions deduplicate for the retained occurrence.
- Known event membership plus scheduled starts within ten minutes of a fixed
  occurrence anchor defines expected POVs. Ungrouped streams stay independent.
  Historic, ended and hidden members are excluded. Same time/game/hashtag alone
  does not merge unrelated streams. Remembered stream ownership survives event
  moves/splits; membership discovered after separate groups were captured does
  not retroactively merge them.
- Dispatch when expected POVs are live/cancelled, or 90 seconds after the first
  signal. A healthy 30-second worker cadence adds up to 30 seconds, so collection
  delay is about 120 seconds maximum, plus query/runtime and Cursor startup.
  Downtime/backoff extends this; it is not an end-to-end latency guarantee.
- Payload: `{protocol:"tsukimi-cursor-batch/v1",batch_id,stream_ids}`. Expected
  scheduled POVs are included as context. No descriptions, keys or images enter
  the payload. The claim's DB snapshot is authoritative. Maximum 64 IDs;
  overflow stays blocked for inspection without failing stream ingestion or
  sending a truncated event.
- One invocation claims the batch before research. A partial unique index
  prevents simultaneous batches for a group. Duplicate deliveries cannot claim
  again. A fixed 30-minute lease includes startup time; no renewal/takeover.
- The separate `cursor_batch_reviewer` identity has explicit permissions, not
  role membership. It cannot SET ROLE to the legacy reviewer. Every product
  mutation requires transaction-local batch/owner IDs; triggers enforce the
  live lease and claimed stream scope. A short SHARE lock fences expiry/finish
  until the correction commits. No transaction spans investigation/network I/O.
- Late live signals stay behind the active owner. One follow-up reviews the
  updated group. Further arrivals remain recorded as `followup_limit`; ordinary
  scheduled reviews own additional debt. Failures/expired runs retain pending
  signals and a reason, with **no automatic retry**. HTTP acceptance is not
  review completion.
- Only visible live groups younger than 24 hours dispatch. Diagnostic state
  has seven-day retention, pruned in chunks of 32 without deleting active
  leases. Process at most four expiries and four sends/tick; at most 24 sends
  per UTC day, configurable downward. Budget-exhausted groups stay pending.

Ownership covers the batch hook. Scheduled Cursor/Grok reviewers and ordinary
worker ingestion keep their identities and may change the same rows. Different
groups may touch a shared external identity. Existing conditional writes and
event-create checks remain necessary. Batching does not correct a wrong team
interpretation, preserve homepage curation or implement presenter exclusions.

## Verification and rollout

The real PostgreSQL suite uses eight connections, synthetic fixtures and a
transactional `net.http_post` capture function. It loads no app env and refuses
non-loopback databases, unexpected database names and existing fixture tables.
It is part of the existing `bash scripts/test-postgres.sh` runner. For an already
provisioned disposable server, set only `TSUKIMI_TEST_DATABASE_URL` to
`postgresql://postgres@127.0.0.1:54329/tsukimi_pr_test` and run the worker's
`vitest.postgres.config.ts`. Unit tests cover default-off and error backoff.

These local tests verify SQL dispatch/ownership. The separate hosted synthetic
trial subsequently passed real pg_net delivery, Cursor claim/finish, duplicate
rejection and guarded corrections with seven deliveries; see the
[receipts and limitations](trial/RESULTS-2026-09-14.md) and
[repeatable fixture setup](trial/README.md). Synthetic evidence does not prove
real-person research quality or production token savings. The subsequent
production canary verified actual research and completion before activation;
token savings remain unmeasured. A repeat must account for inherited secret scopes, the saved snapshot
checkout and an approved database network path before sending a webhook.

1. Create a webhook-only Cursor test automation with a disposable DB environment.
   Attach no production DB, GitHub findings, Discord or platform secrets. Use
   synthetic fixtures and the `cursor_batch_reviewer` identity.
2. Prepend the [synthetic adapter](trial/REVIEW.md) to
   [BATCH-LIVE.md](BATCH-LIVE.md), supply its reviewed fixture runner, and read
   the saved prompt back. The batch prompt is generated from
   current LIVE rules; run `node scripts/automation-cursor-batch.mjs [--check]`
   when LIVE changes. Keep the existing production hook's LIVE prompt.
3. Apply 0020, 0063, 0074 and 0078 to the fixture database, enable capture there, and
   store the test endpoint/key through secret parameters. Enable LOGIN and set
   a separate password for the batch role only in that environment. Never put
   keys in source, issues, output or command arguments. No existing key rotates.
4. Send seven starts and verify one request, one claim and one synthetic
   correction. Replay the payload and verify zero research/writes. Send a late
   POV while owned, then verify one follow-up after completion. Expire ownership
   and verify stale writes fail. Limit the trial to eight total deliveries.
5. After reviewing the hosted result and authorizing production activation,
   verify the actual scoped production connection, prompt and network path.
   Manually apply 0074 and 0078 to the intended deployment database, provision
   the separate restricted batch login/automation and store
   its distinct endpoint/key in `cursor_review.config`. Do not use the broad
   legacy role script for this login. Check the product-table ACLs/security advisors and verify the actual
   connection. Supabase's inherited pg_net access is an existing direct-SQL
   platform permission, not a batching correctness gate; do not claim this
   role is isolated from every internal schema. See the
   [production preflight note](production/NET-ACCESS-NOTE.md).
6. Explicitly deploy the existing Render worker with
   `CURSOR_REVIEW_BATCH_ENABLED=true` while DB mode stays disabled. Check one
   zero-counter drain. Optionally use `batch-mode.sql` with `-v mode=shadow`:
   shadow captures groups, preserves legacy delivery, and sends zero batch hooks.
7. Inspect and archive only reviewed shadow rows before activation. The script
   refuses pending backlog so it cannot replay old production signals. Run
   `psql ... -v mode=active -f docs/automations/grok-second-pass/batch-mode.sql`.
   It rejects the old endpoint, atomically disables legacy triggers, and enables
   queued delivery. Never activate merely because source merged.

Rollback uses the same script with `-v mode=disabled`. It invalidates current
batch owners and restores legacy row triggers atomically. Turn the worker flag
off too. Retain diagnosis rows; do not silently replay them or automatically
resend uncertain deliveries. A manual retry requires inspection and the same
delivery budget. Shadow/rollback backlog must be inspected before reactivation.

Inspect counts/statuses only: config mode/day/dispatched/limit, groups by blocked
reason, batches by state/expiry. Never `SELECT * FROM cursor_review.config`.
Inspect pg_net response only for a known request_id; never dump headers/keys.
The transport uses the existing [pg_net async POST contract](https://supabase.com/docs/guides/database/extensions/pg_net),
which starts requests after transaction commit. No extension version is pinned.
The September 14 Cursor UI issued an `https://api2.cursor.sh/automations/webhook/<UUID>`
endpoint. Migration 0078 accepts that exact host/path while preserving the prior
api.cursor.com allowance; 0074 alone rejects the new endpoint. It leaves all
modes, triggers, credentials and counters unchanged and skips databases without
the optional batching schema.

## Quota impact

- Classification: gated recurring work. No added hosted work while the worker
  flag and capture triggers remain off. No new service, cron, YouTube/Gemini
  calls, public-route query or Vercel render behavior.
- Meters: Supabase SQL/egress/storage, existing Render daemon work, Cursor model
  calls and existing CI. September 15 JST production preflight showed 1.46/5 GB
  egress and 0.444/0.5 GB database in the Sep 11–Oct 11 cycle. These are dated
  observations; remeasure before adding usage. The production canary displayed
  approximately 1.2M Included Cursor tokens, without a comparable baseline.
- Enabled delta: 86,400/30 = **2,880** small SQL calls/day for one worker. Only
  `{sent,expired}` returns: <64 JSON bytes × 2,880 = <180 KiB/day payload, plus
  PostgreSQL/TLS overhead. Five-minute failure backoff; same existing pool.
  At most 24 POSTs/day × <3 KiB = <72 KiB/day payload. Maximum two per group.
  Seven related starts become one initial run instead of seven, with at most
  one follow-up. Model/research savings remain unmeasured.
- Queue bookkeeping adds one claim and one finish per successful run (at most
  48 normal calls/day), plus one ownership assertion per correction transaction.
  Row guards use the same short transaction, with no extra network round trip.
  Review scope stays bounded to 64 streams; existing investigation limits apply.
- Storage scale: ~3 KiB group arrays plus two ~2 KiB batch snapshots for a full
  group, before row/index overhead. At an illustrative 100 groups/day, seven-day
  array retention is <5 MiB. Input is the existing stream-transition rate.
- Guard/measurement: SQL regressions enforce tick/day/group/size limits and one
  owner. Compare dispatch/pending/blocked counts, known pg_net responses, Cursor
  duration/fetch counts and provider bytes during the isolated trial and bounded
  rollout. One staging PR reuses CI; no new recurring monitor or load test.

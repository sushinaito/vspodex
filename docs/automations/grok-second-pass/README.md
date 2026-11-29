# Second-pass review automations

The opt-in [Cursor batching path](BATCHING.md) is active in production after
the [September 15 rollout](production/ROLLOUT-2026-09-15.md). New installations
still default to disabled; source merges do not activate it.

The production path has eight scheduled Cursor reviewers, one batch webhook
reviewer and one Grok Bot routine. The legacy Cursor webhook remains available
for rollback, with its database delivery triggers disabled.
They verify visible live/upcoming streams, inspect current thumbnails, and apply
narrow evidence-backed corrections. They share a private daily GitHub issue so
later runs can reuse fresh findings and recognize unresolved work.

The baseline dashboard inventory was verified on **2026-09-11 JST**;
September 14–15 updates are recorded below. Git stores paste-ready snapshots;
committing these files does not update a dashboard.
The old combined/three-hour setup is historical. Preserve the current schedules
and models unless a separate change is authorized and quota-assessed.

| Runner | Trigger (JST) | Model | Prompt | Automation ID |
| --- | --- | --- | --- | --- |
| `grok-0900` | Daily 09:00 | Gemini 3.8 Flash High | [SWEEP.md](./SWEEP.md) | `e3f13514-a5e1-11f1-a7d1-d6b4613131ce` |
| `grok-1200` | Daily 12:00 | Cursor Grok 4.6 High | [SWEEP.md](./SWEEP.md) | `f56b1e90-a695-11f1-a7d1-d6b4613131ce` |
| `grok-1500` | Daily 15:00 | Cursor Grok 4.6 High | [SWEEP.md](./SWEEP.md) | `24b7ef85-a696-11f1-a7d1-d6b4613131ce` |
| `grok-1800` | Daily 18:00 | Cursor Grok 4.6 High | [SWEEP.md](./SWEEP.md) | `35f1c387-a696-11f1-a7d1-d6b4613131ce` |
| `grok-2000` | Daily 20:00 | Cursor Grok 4.6 High | [SWEEP.md](./SWEEP.md) | `48f362d9-a696-11f1-a7d1-d6b4613131ce` |
| `grok-2100` | Daily 21:00 | Cursor Grok 4.6 High | [SWEEP.md](./SWEEP.md) | `70416d0e-a696-11f1-a7d1-d6b4613131ce` |
| `grok-2200` | Daily 22:00 | Cursor Grok 4.6 High | [SWEEP.md](./SWEEP.md) | `7dc1527d-a696-11f1-a7d1-d6b4613131ce` |
| `grok-2300` | Daily 23:00 | Cursor Grok 4.6 High | [SWEEP.md](./SWEEP.md) | `90f060a3-a696-11f1-a7d1-d6b4613131ce` |
| `grok-second-pass-hook` (rollback standby) | Legacy webhook; DB triggers disabled | Cursor Grok 4.6 Medium | [LIVE.md](./LIVE.md) | `f1942502-a45c-11f1-a7d1-d6b4613131ce` |
| `VspoDex batch go-live reviewer` | Batched go-live webhook only | Cursor Grok 4.6 Medium | [BATCH-LIVE.md](./BATCH-LIVE.md), pinned private runtime copy | `cc54645d-b053-11f1-bf4b-42ffb4d10ea7` |
| Grok Bot Tsubaki | `CRON_TZ=Asia/Tokyo 30 0-1,8-23 * * *` | Existing bot setting | [GROK-BOT.md](./GROK-BOT.md) | `tsukimi-next-full-sweep` |

Grok Bot runs hourly at `:30` in the existing 00–01 and 08–23 JST active
hours (18 sweeps/day), verified again on September 14. See the
[schedule update](../../agent-context/grok_bot_hourly_schedule.md).
The [Twitch repair installation record](TWITCH.md) confirms all nine Cursor
prompts were saved and reloaded on September 14. Grok's later live-page writer
and matching prompt are also deployed and verified through its actual
connection. The Cursor schedules are unchanged; production batching was
subsequently enabled in the September 15 rollout.

The eight Cursor sweeps retain separate scheduled triggers; the production
batch reviewer remains webhook-only. The legacy hook dashboard remains enabled
for rollback, but its database delivery triggers are disabled. Mixing the
triggers caused skipped
scheduled runs in the [earlier installation](../../agent-context/grok_second_pass_schedule_skipped.md).
`Sentry watch` and Grok Bot's signal monitor are separate and were not changed.

On September 15, `grok-1500` was changed from **No Repository** to the existing
`sushinaito/vspodex` environment after the lab isolation scope change
removed its injected secrets. The other scheduled reviewers already selected
that environment. The batch hook selects `tsukimi-cursor-batch-reviewer` on
`main` with its own restricted credential. The [access repair record](../../agent-context/cursor_reviewer_access_repair.md)
contains actual runtime checks and their limits. Secret values/scopes, lab
isolation, schedules, models and production prompts were preserved. Establish
actual DB capability once; do not hunt credentials or infer access from a repo
selection alone.

## Shared daily findings

Read [DAILY-SYNC.md](./DAILY-SYNC.md) for the protocol, limits, verification,
rollover, and rollback. The nine legacy Cursor reviewers retain their existing
GitHub MCP attachment. The production batch reviewer received the same existing
connection on September 15 and successfully read the private daily issue in an
actual automation Test run; see the access repair record above. Grok Bot uses
its existing GitHub connector and is the sole keeper of the compact issue body
and daily rotation. The initial log is
September 11's issue #1044.

A local standard-library checker validates and deduplicates the keeper body;
see [automation-daily-sync.mjs](../../../scripts/automation-daily-sync.mjs).
There is no new cron, service, DB table, app-route lookup, or repository-file
write for findings. Findings are advisory evidence with expiry and exact
scope checks. They never replace current thumbnail inspection, database
conditional writes, or verification of affected row counts.

## Review boundaries

New verified team events use
`public.review_create_stream_event(event::jsonb,members::jsonb)` from
[migration 0063](../../../packages/db/migrations/0063_review_event_safety.sql).
Apply it before installing the matching prompts. It checks the exact observed
membership/provenance/timestamp, accepts at most 64 streams, and commits the
parent and all attachments together. Contention or stale state means defer;
never generate another slug to force a stale correction. It runs with the
caller's existing table/column permissions. The database also rejects a direct
`grok_second_pass` parent INSERT that would commit with no members; worker
event detection is excluded from that guard. Existing empty events are not
deleted by this migration.

The [DB role SQL](../../../scripts/db/roles/grok_second_pass_role.sql) is the
permission source of truth. The installed prompts now state its distinct
collaborator grants explicitly:

- Existing rows: update only `review_status`, `matched_channel_id`, and
  `external_streamer_id`; preserve `source`, `confidence`, and `raw_name`.
- New verified missing rows: insert only the seven granted columns, with a
  verified identity link and `source='manual:grok-review'`. The DB trigger stamps
  the source when connected as `grok_second_pass`.
- `stream` is SELECT-only. Do not attempt `FOR UPDATE` or `FOR SHARE` there.
  Read again narrowly and defer incompatible changes.

Finish sibling-POV, alias, host and required avatar/thumbnail checks before a
collaborator mutation. An approved external need not have a roster channel.
Check at most four stored candidate avatars with the current run's own model;
never use the worker's `GEMINI_API_KEY`, another agent, or a full-roster scan.

For a named participant missing from the database, follow the bounded public
profile path in all three prompts: direct Twitch/YouTube link first, otherwise
the participant's X/Twitter profile and its linked platform account. These reads
share the existing three-call identity/availability budget. An unavailable
profile, unknown live status and a verified correction blocked by DB access are
different outcomes. See [identity verification cases](./IDENTITY-VERIFICATION.md)
and the [operational fact](../../agent-context/reviewer_identity_profile_links.md).
A participant's `raw_name` must match its cited evidence, and a lookalike is never
linked; see the [October 2 name policy](./NAME-EVIDENCE.md).

Read both platform slots in the same scoped external-identity lookup. Keep one
person as one identity. Parse live flags as boolean values and distinguish
unknown availability from offline. Writable Cursor reviewers materialize verified Twitch live destinations with
the conditional SQL embedded in their prompts. Live channel playback needs no
VOD; background archive/expiry reconciliation continues in the worker. Grok
uses the named `review_twitch_live` operation after migration 0077 and worker rollout;
verify its actual `twitch_live` capability. See
[TWITCH.md](./TWITCH.md). Install complete matching prompts, not the old
worker-only patch.

After classification, `stream.topic_slug` is usually an inactive ingest hint;
`freechat` is the category exception and text search can still match the raw
hint. Do not repeatedly clear it for disagreement with effective classification.

## Connections, notifications, and maintenance

Cursor retains the existing `DATABASE_URL`/`grok_second_pass` connection and
optional platform credentials and Discord notification secret. Grok Bot retains
its existing Supabase connector but must obey the same write boundaries even
if its connector has broader privileges. Migration 0063 grants the existing
reviewer role EXECUTE on the invoker function; no table privileges or secrets
change.

On September 12, Grok's native Supabase connector reported
`supabase_read_only_user` and rejected writes in a read-only transaction even
though the routine says `MODE=write`. Its exposed SQL tool accepts only
`project_id` and `query`; neither the connector tools nor its documented settings
offer a writable-mode toggle or database-role selector. Authenticate/restart and
free-text connector instructions are not a supported privilege switch. The
prompt now checks capability once with the initial snapshot, skips known
read-only writes, and records one persistent connection incident. This does not
restore write access. A separately configured restricted connection is required;
do not grant writes to the shared read-only role or reapply the broad role SQL
as a workaround. The native app reports custom MCP configuration support, but
no custom database connection is installed by this change.

The daily-log permission explicitly includes bounded READ operations, including
`issue_read` with `method=get_comments`, not just posting findings. An 08:48 JST
approval incorrectly treated the five-comment read from the verified September
12 daily log, issue #1052, as arbitrary issue access. A scoped automatic-approval
rule was saved in Grok Bot General settings for reading matching daily-log
bodies and pages of at most five comments in this repository. General
auto-review remains enabled; the rule grants no arbitrary repository access.

The updated Grok helper keeps incident delivery receipts separate from expiring
review evidence. Unchanged historical Twitch debt is checked without repeatedly
fetching upstream status solely for that expired row. Current live/upcoming
collaborator checks remain mandatory. See the delivery lifecycle and fixed
budgets in [DAILY-SYNC.md](./DAILY-SYNC.md).

Notifications use the existing route only for effective changes or actionable
escalations. Curl-based delivery specifies a User-Agent and connection/overall
timeouts. Do not send diagnostic pings; record delivery only when confirmed.
GitHub comments can notify repository subscribers, so the shared log batches
novel findings and avoids mentions and all-clear posts.

For a prompt update, paste the matching file into every intended dashboard,
save, reload, and compare its text. Verify the model, trigger, active state and
GitHub connection separately. On Grok Bot, update only the existing routine's
prompt through its chat tooling, then inspect the saved routine and the update
receipt. The native field can truncate long text; a partial display alone is
not proof of an exact full-text match.

`REVIEW_MODE=report-only` disables DB writes when configured. To disable only
sharing, follow the explicit rollback in [DAILY-SYNC.md](./DAILY-SYNC.md).
Do not rerun role SQL, retarget the webhook, regenerate credentials, create more
sweeps, or deploy the worker merely to update these instructions.

## Quota impact

- Meters: existing Cursor/Grok model input, GitHub requests and bounded local
  keeper CPU; one source PR uses the existing CI/staging release path.
- Expected delta: no added scheduled runs. At the observed 66 review runs/day
  (including 22 hooks), the protocol permits at most 374 GitHub calls/day (v1 allowed 508); this
  estimate scales with actual hook volume. Details and fixed prompt overhead
  are in [DAILY-SYNC.md](./DAILY-SYNC.md).
- Guard/measurement: three normal reads/run, one novel comment/run, no posting retries, bounded
  keeper compaction with code-checked entries/expiry, byte limits, and recorded
  call counts. The 80-comment
  daily stop is cooperative, not an atomic service-enforced limit. No token
  savings are claimed before observing normal runs.

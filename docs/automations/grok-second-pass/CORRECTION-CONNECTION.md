# Grok Bot correction connection

**Initial connection (September 14, 2026):** release #1111 deployed
`5e1ccaaaa4217ae3ff6e2cb9cb902186e5578c27` on the existing worker as
`dep-dajlnhnqj5pc73e4ic6g`, live at 02:29:17 UTC with healthy readiness.
The owner completed the connector upload; no repeat credential entry is needed.
Initial tool loading failed on transport/discovery quotas, which #1111 repaired
without changing database grants or credentials.

At 11:32:16 JST Grok confirmed one successful reload, all six tools, and one
review_capabilities call returning project projectrefplaceholdr, role
grok_bot_corrections, read_only=off, ready=true, and chips/classification/events/
create_event all true. The saved routine, hourly cron and helper are unchanged.
No extra sweep or synthetic production write was performed. Do not rerun the
existing role creation script.

Native Grok Supabase SQL runs as `supabase_read_only_user` in read-only
transactions. Its tool schema has no database-role selector. It remains the
reader. A separate authenticated MCP endpoint on the existing Render worker
provides named correction operations using a new backend-only database login.
The owner's September 14, 2026 instruction authorizes this setup. This does not
change Cursor's `grok_second_pass` role or its password.

## Durable-budget release verified

Release #1120 merged
`41b757a841c91a063376cc716fd3dc93e78bf1a4` after the owner's exact release approval.
Migration 0073 was applied first. Existing Render worker deployment
`dep-dajqtv6k1f9s7393gtv0` became live at 08:24:30.629796 UTC on September 14;
health was OK/ready with zero consecutive failures. No credentials changed.

At 17:28:23 JST actual Grok reported one capability call through the existing
connection, with `budget_policy=durable-separate-v1`, `ready=true`,
`role=grok_bot_corrections`, `read_only=off` and all four correction flags true.
No reload or direct HTTP probes were used. The routine panel independently
showed Active on, `CRON_TZ=Asia/Tokyo 30 0-1,8-23 * * *`, and the saved durable
allowance/error-handling passages. This remains 18 daily scheduled slots.

Fresh snapshots and two collaborator attempts for the fishing stream
`NhZF17QPKi8` returned `already_linked`, `changed: 0`: approved effective guest
links already covered Mea (`kagura0mea`) and Ririmu (`MakainoRirimu`). Their
alias LLM rows remain pending/unlinked; that alone does not mean the effective
guest is missing. No duplicate correction, synthetic row, full sweep or issue
comment was created. Actual Grok admission and duplicate protection are
verified; these attempts did not perform a new production mutation.

## Server setup

Apply `scripts/db/roles/grok_bot_corrections_role.sql` once with an operator
connection, then set a randomly generated login password privately. The script
refuses an existing role to avoid silently replacing credentials or grants.
This backend role has explicit SELECT on seven editorial tables and narrow
correction writes. BYPASSRLS is confined by those named object grants; it has
no memberships, administrative powers, user-data grants or future-table grants.
Never grant it to the native read-only role, `anon` or `authenticated`.

Configure only on Render service `srv-xxxxxxxxxxxxxxxxxxxx`:

- `GROK_CORRECTIONS_DATABASE_URL`: pooler URL for
  `grok_bot_corrections.projectrefplaceholdr`, transaction port 6543.
- `GROK_CORRECTIONS_TOKEN`: independent random bearer token, at least 32 characters.

Neither value belongs in git, logs or a chat message. The database password
never goes onto Grok's shared cloud computer. The endpoint refuses other DB
usernames and never falls back to the worker's `DATABASE_URL`. Missing or
invalid configuration returns 503 and opens no database connection. One
explicit worker deployment is needed; auto-deploy remains off. Preserve all
other environment variables and rollout flags. `/health` stays in-memory.

## Grok registration and prompt

Register `tsubaki-corrections` as a remote HTTPS MCP server:
`https://your-worker.onrender.com/mcp/corrections`, with its bearer token in
the `Authorization` header. Use Grok's secure connector configuration for the
token. Static bearer auth is supported by its AddMcpServer schema. This grants
the tools to Grok's shared bot computer, so the scheduled prompt must explicitly
name the authorized reviewer use; the token's server-enforced action boundary
applies to every caller.

Install the updated `GROK-BOT.md` routine prompt and retain its existing
`CRON_TZ=Asia/Tokyo 30 0-1,8-23 * * *` schedule and daily-log helper. Confirm the
saved prompt after reload. Do not disable general tool approval review.

Call `review_capabilities` through Grok and require the exact project, role,
`read_only=off` and `ready=true`. Test a fresh evidenced correction only when
one exists, then read the effective state through the native reader. If no
correction is justified, report that capability is verified and defer the first
write verification to normal review; do not manufacture production test rows.

Supported tools: capability, bounded target snapshot, existing classification
correction, collaborator insertion/link/status correction to existing approved
identities, event attach/move/detach, atomic new team event with 1–16 members.
Verified current Twitch live destinations are additionally supported by
`review_twitch_live` after migration 0077 and the matching worker release.
`review_snapshot` accepts an optional `twitch` target with external identity and
actual broadcast IDs; it returns the matching primary/secondary Twitch slot and
precise target revision. Require `review_capabilities.twitch_live=true`.
External identity mutations, YouTube/ended/archive lifecycle writes, event
metadata updates, arbitrary SQL and infrastructure operations remain unavailable.
The existing worker continues discovery and later archive/expiry reconciliation.

## Twitch live writer rollout

The owner requested the missing live-page capability on September 14. Migration
`0077_grok_twitch_live.sql` was applied before release #1130. It adds
only named `external_stream` columns to the existing backend role and admits
`review_twitch_live` into the existing correction/row buckets. It never resets
counters, changes credentials or grants anything to the native reader.
Do not rerun the role-creation script against an existing login.

The tool executes the same conditional SQL as the tested Cursor prompt. Evidence
must be at most five minutes old, with actual broadcast ID, broadcaster/login,
start time, linked approved identity and current host/target revisions. It
preserves curated metadata and provenance, reuses correct live pages (including
worker-matched VOD keys), checks identity again after waiting for a conflicting
writer, and rolls back if the host changed. No VOD is required. The server exposes
seven named tools; existing clients need one supported discovery refresh if their
cached schema does not include the new operation. Preserve routine/helper,
connections, approvals and batching-disabled state.

Local validation covers the authenticated HTTP → restricted role → live-page
write → readback, primary/secondary identities, duplicate detections, stale and
conflicting observations, identity changes during a lock wait, metadata/grant
boundaries, and shared budget exhaustion. Release #1130/main
`8e0c8979ca5f833134d575b629c870cfe6791be6` is deployed as
`dep-dajuqjh42hec73901ogg`, live at 12:50:25 UTC with healthy poll ticks.
The matching website deployment is READY.

At 12:56:33 UTC actual Grok reported the new tool was already loaded, with no
reload. Its capability call returned the exact project/role, read_only=off,
ready=true, twitch_live=true and durable-separate-v1. Fresh current Twitch GQL
evidence and a snapshot for Runa's naohiro21 collaborator led to
review_twitch_live returning unchanged/changed:0. It reused the existing
/watch/twitch/2873904813 destination and verified that live row through the
native reader. No synthetic or forced write was performed.

Grok reported saving all four capability passages and the 3,478-byte Twitch section
(LF/trim SHA-256 9be6a70e05002e80f768e3e5bcbe6a98949477b70b108d9b4461f8b80ccacb22).
The routine panel independently showed the updated passages at 12:57:56 UTC,
with Active on and the same :30 cron. See the detailed
[rollout receipt](../../reviews/2026-09-14-grok-twitch-live-writer.md).


Stale revisions, conflicting memberships, locks and budget exhaustion defer
without retries. Budget errors include an exact reset time and exhausted
allowance; continue independent supported work only with fresh required reads. SQL transaction failures roll back. An HTTP disconnect can
occur after commit: read the effective state before any future attempt. Audit
JSON stays in PostgreSQL; history overflow defers instead of deleting history.
Existing collaborator provenance remains intact and new rows are signed
`manual:grok-review`.

## Quota impact

- Meters: Render build/runtime/bandwidth; Supabase query calls, connections,
  egress and editorial row growth; ordinary PR validation minutes.
- Expected delta: no new service, schedule, polling, platform API calls, web
  cache invalidations or page-render changes. One worker rollout. Existing 18
  daily sweeps typically add one capability read plus two calls per actual
  correction. Example ten corrections/day: 18+2×10=38 admitted calls/day;
  at 2 KiB/call this is at most 76 KiB of correction result payload.
- Hard bounds: durable independent UTC hour/day allowances: capability checks
  8/64, snapshots 64/256, correction attempts 32/256, row units 32/768. Tool
  allowances total 576/day; reads cannot consume correction credits. Four
  reusable private counter rows survive worker/connector restarts. Unused
  capacity is immediately available. Admission commits before execution, so
  stale/failed attempts count. Apply `0073_grok_correction_budget.sql` before
  worker rollout; replay preserves usage. Missing migration fails closed.
- Maximum tool result payload remains 576×2 KiB = 1.125 MiB/day, plus PostgreSQL
  framing, type discovery and the small admission result. Admission adds one
  SQL call per attempted tool; results are <=512 bytes in local verification,
  <=19 KiB/day for the 38-call example and <=288 KiB/day for 576 admissions.
  Cached exhausted allowances do no database work until reset. Rejections
  name bucket, period, limit, remaining, required and retryAt. A large rejected
  event does not consume a call/row allowance or block a smaller fitting chip.
- Static MCP traffic has separate memory-only allowances: 24 schema lists/hour
  with eight initial lists; 240 HTTP requests/hour with 120 initial requests.
  The startup allowance accommodates seven client setups plus 32 corrections.
  Seven-tool schema JSON is 7,983 bytes; 36 lists/day is about 281 KiB/day,
  around 66 KiB/day more than the previous six-tool JSON, excluding framing.
  Transport/discovery rejections include their actual Retry-After. No SQL is
  run for metadata. Requests <=16 KiB, one DB call in flight, pool max=1,
  idle_timeout=0, no retries, 3-second SQL and 500ms lock limits. Each new event
  charges its parent and member count. Counter state is fixed at four rows;
  collaborator names <=100 characters and audit JSON <=16 KiB.
- Baseline/headroom: September 14 bounded database-size read: 443,632,787 bytes
  (~444 MB of 500 MB). Egress cycle September 11–October 11; current egress
  headroom remains unknown and was not assumed from the September 12 baseline. Normal correction volume is small; the
  rate caps are ceilings, not forecasts. Ordinary worker ingests still own
  their independent budgets. Do not raise caps or add replicas without a new
  quota assessment.
- Verification: local HTTP authentication/schema/budget tests; real PostgreSQL
  grant, stale-CAS, audit, effective-chip and atomic-event tests. Observe actual
  Grok capability/result payloads after activation; avoid a production load test.

To revoke Grok promptly, remove or rotate the endpoint bearer token on Render
and deploy the config. The native reader and Cursor remain independent. To
disable the backend login as well, use an operator `ALTER ROLE
grok_bot_corrections NOLOGIN` and terminate only its sessions if immediate
revocation is needed. Never repurpose the native read-only role.
# Reverse collaborator evidence

After migration 0095 (`0095_reverse_collaborator_evidence.sql`) and the matching worker release, `review_capabilities` advertises `reverse_collaborators`. `review_find_collaborators({stream_id})` reads cached reverse mentions and peer metadata through the existing authenticated connection. It shares snapshot admission and a separate 20-uncached-lookups/Pacific-day cap. It does not edit editorial data. Responses can be 8 KiB; other tools retain their 2 KiB limit.

Optional `mode: "verify" | "search"` requires `REVERSE_COLLAB_YOUTUBE_ENABLED=1` on the worker and the existing YouTube keys. The flag defaults off. Verify fresh project search headroom before enabling; the feature's own durable ceilings are 20 searches and 60 ordinary units/Pacific day, with ordinary usage precharged below the shared 75% cutoff. No extra bot credential is needed. A fresh successful cache-only call proves only the cached path; provider activation needs separate validation. Reconnect tool discovery and update the saved Grok Bot prompt only during the authorized worker rollout. Keep the existing schedule unchanged.

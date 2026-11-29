# Typed PostgreSQL HTTPS operations

Resolve `client/automation-review-postgres-client.mjs` and its sibling
`automation-review-output.mjs` from this verified immutable runtime. Node
22.14+; exactly `node <bundle>/client/automation-review-postgres-client.mjs
--mode scheduled` or `--mode batch`, one JSON request on stdin and one complete
`{protocol,result}` success envelope on stdout. No arbitrary SQL, redirect,
automatic retry, package install, database fallback or broader connection.

Scheduled mode uses only `SCHEDULED_REVIEW_URL` ending exactly
`/internal/scheduled-review` and `SCHEDULED_REVIEW_TOKEN`; batch uses only
`CURSOR_REVIEW_URL` ending `/internal/cursor-review` and `CURSOR_REVIEW_TOKEN`.
HTTPS, verified certificates/SNI and the existing configured HTTPS proxy are
required. Never print URLs with secrets, tokens, proxy credentials or auth
headers. Mixed role URL/token variables, raw PostgreSQL/database credentials,
TLS-disable flags, path/query/hash/credential misuse and invalid requests fail
before dispatch. No environment-file hunting. `REVIEW_MODE` is write or
report-only; an invalid mode stops. The server also enforces its configured mode.

The bootstrap driver alone performs the initial capabilities and scheduled scope or batch claim_ready operations below and emits the authoritative tsukimi-chatgpt-review-driver/postgres-https-v1 run receipt. The reviewer must consume that receipt and never repeat those calls, register a second run, generate a replacement UUID or claim again. The reference shapes describe driver and later client operations; they are not instructions to repeat startup.

Every scheduled request has `protocol:"tsukimi-scheduled-review/v1"`; every batch
request has `protocol:"tsukimi-cursor-review/v1"`. Unknown keys/operations reject.
`capabilities` has no run/owner fields and returns actual restricted role,
`storage:"postgres"`, mode, readiness and supported limits/operations. Cache it
once; disabled/unready/wrong role means stop. A capability response never proves
visual inspection or permission to broaden operations.

Scheduled: generate one fresh random lowercase UUID `run_id` for this invocation.
Call `scope` with it exactly once to register a fixed lease of at most 60 minutes
and return `{stream_ids,observed_at,run_expires_at}`. The list contains all visible live or
scheduled streams, including far future; over 4,096 IDs fails without truncation.
Use the exact run_expires_at receipt as the deadline, never derive a new lease from startup or observed_at. Every subsequent non-capability operation uses this same run_id. Do not reuse,
renew, re-register, or replace it when denied. The eight UTC-day run starts and
128 requests/run are durable ceilings, not permission for extra scheduled runs.

Batch: generate one fresh random lowercase owner UUID, then exactly one
`{protocol,operation:"claim_ready",owner_id}` before research/GitHub/images.
Only an exact `status:"claimed"` result with valid batch_id, 1..64
distinct stream IDs and lease permits continuing; `unavailable` ends quietly.
The server registers this run inside the claimed transaction. No supplied batch
ID or payload drives the pickup. The claim result has no owner_id field: the driver retains its original request owner_id in the verified receipt. All later requests include the returned
`batch_id` and original `owner_id`; use owner_id as the local evidence run_id.
The unchanged queue grants a fresh at-most-30-minute lease on pickup, 24 batches
per UTC day, at most two rounds and one queued follow-up. No renewal, second
pickup, webhook fallback, self-launched run or replay. Batch `scope` returns the
authoritative claimed IDs after checking current ownership.

No research/thinking/network fetch occurs in a database transaction. Server
transactions have 5-second statement, 1-second lock, 5-second idle limits and
dedicated LOGIN identity; batch scope/owner is checked before and after work.
Product operations enforce currently visible live/scheduled hosts on active,
approved channels and exact host revision, without locking the SELECT-only
stream table. Database triggers and conditional writable-row checks remain.

## Reads and identity lookup

`read` has `query:{table,columns,where,limit?,after?}`. Only the nine projections
in SCHEMA.json, 1..32 distinct named columns, 1..8 predicates, <=80 bound values,
<=16 KiB query, 1..64 rows/page and <=48 KiB row payload. Predicates are
`{column,op:"eq"|"lt"|"lte"|"gt"|"gte",value}` or
`{column,op:"in",values:[1..64 scalars]}`. No SQL expressions, joins or unfiltered
read. Ordering comparisons are restricted to appropriate numeric/UUID/time
types; JSON/array predicates are unsupported. Results are
`{rows,column_types,next}`. Request the next UUID with the same projection and
predicates until next is null, within the same run budget. A limit is a page
size, never authority to discard the rest of the scope.

Booleans stay booleans, integer/smallint stay numbers; UUID/text/enums/real/array/
JSON/time stay lossless strings (or null). PostgreSQL arrays are JSON array text
strings, JSON is JSON text, and timestamps use six-digit UTC precision. Parse
for interpretation while retaining exact wire strings for expected values;
never round or reconstruct timestamps through JavaScript Date. The synthetic
`stream.host_revision` and `stream_classification.row_revision` are 32 lowercase
hex server hashes; request them for every proposed correction. A host revision
is separate from the SHA-256 shared-findings evidence revision.

`lookup_identities` adds 1..4 `terms` (<=512 chars), allowed `fields`,
`match:"exact"|"contains"`, optional case_sensitive/where; only channel,
channel_platform_link, external_streamer and the exact fields in SCHEMA.json.
Terms are data, aliases match individual aliases, not serialized array text.
Candidate and identity-research limits from the review prompt still apply.

`find_collaborators` has stream_id and optional <=2 approved external UUID
suspects. It uses the existing cached PostgreSQL reader/matcher and shared
20-lookups/Pacific-day reservation, not a fresh YouTube/search/model budget.
Durable admission allows one attempted operation per run, including failures;
at most one scoped host. Denied/empty/truncated/unavailable remains inconclusive.
No local psql/reverse-cache adapter is packaged or allowed as fallback.

## Product corrections

Every mutate/create_event/upsert_twitch carries 1..64 distinct
`hosts:[{stream_id,host_revision}]` from actual reviewed metadata. Classification
carries its one stream_id/host_revision. Re-read affected old fields once just
before a decision; after stale failure never replace expectations merely to
force the old decision. Only a proven changed-row receipt plus narrow post-write
verification permits an applied report.

`mutate` has 1..48 `mutations`, total <=1 MiB. Each is
`{table,operation,values?,key?,expected?}`. Insert has values only; update requires
a unique key, values, and expected containing EVERY changed old field. Delete
has key and expected, no values. Null expectations are explicit. Only granted
columns in SCHEMA.json. Generic writes cannot touch classification raw_json,
stream, event parents, queues or control tables. Collaborator provenance and
duplicate/identity/host-link rules remain. External identities/streams must be
related to reviewed hosts, and server fixes new collaborator source to
manual:grok-review. All mutations apply in one transaction or roll back;
success `{status:"applied",changed,rows}` must match the requested mutation count.
The sole delete is stream_event_stream with full event_id, added_reason,
added_at expectations. Never delete a collaborator or globally reject a valid
person to fix one attachment.

`classification` has stream_id, host_revision, expected_revision from the actual
classification row, reason (1..400 chars), and
`value:{stream_type,game_canonical,resolved_topic_slug}`. Reuse established
mapping spelling; unknown mapping defers. Server constructs the exact audit
actor grok-second-pass, timestamp, reason, previous changed-field values,
preserves unrelated raw_json/history and old override, and appends the new
override. Do not supply raw audit JSON or generic raw_json updates. Only
status=applied with changed=1 is a new correction; unchanged/stale/
unknown_mapping/audit_limit is not applied.

`create_event` carries event={id,slug,title,detection_method:"collab_overlap",
event_tag?,starts_at?,ends_at?} and 1..64 distinct members (<=64 KiB):
`{stream_id,expected_event_id,expected_added_reason,expected_added_at}`. The
existing atomic public.review_create_stream_event performs parent+all
memberships in one guarded transaction. All orphan expectations are null;
preserve full timestamps. Only status=applied and changed=members.length is
applied; busy/stale/conflict/out_of_scope/missing helper defers without retry or
alternate slug. Do not update event descriptions or banner state.

`upsert_twitch` carries the exact upstream evidence fields
`{host_id,external_id,broadcaster_id,handle,broadcast_id,started_at,observed_at,
expected_updated_at,title,thumbnail_url}`. IDs/handle must match the approved
identity's primary OR secondary Twitch slot and current host chip. Broadcast
and broadcaster IDs are 1..32 digits, handle is 1..25 ASCII alnum/underscore,
title <=512, HTTPS thumbnail URL <=2048, serialized evidence <=8 KiB. Observation
is actual upstream time <=5 minutes old; start <=observation and start+36h>now.
Server executes the frozen static conditional SQL: exact expected_updated_at,
same identity/start, no newer observation or usable same/newer live destination;
updates preserve existing title/artwork/provenance. No guessed VOD or expiry
extension from now. Applied requires the actual changed row; deferred/zero row
is not renewal. Post-commit verify current destination, handle and host chip.

## Accounting, completion and unknown outcomes

Admission commits before the product transaction, so failed operations consume
their reservation. Exact serialized UTF-8 `{protocol,result}` bytes are charged
inside that transaction BEFORE commit; byte denial rolls back product changes.
UTC daily caps: scheduled 1,024 requests/8 MiB; batch 1,536 requests/4 MiB.
Per-run caps: scheduled 128 requests/1 MiB, batch 64 requests/512 KiB.
Capabilities and empty pickup use global accounting only; they create no run.
Limits, leases, run starts and one reverse attempt survive process restarts,
deploys and migration reapply. No caller reset, new UUID bypass or provider
budget borrowing. Errors are short, finite and credential-free.

Batch `finish` has succeeded boolean. Once final narrow verification and the
unchanged coverage checker pass, request true once; otherwise request false
once, preserving prior committed repairs. `{acknowledged:true}` acknowledges
the requested outcome; false+true means recorded FAILED. Keep
finish_requested_succeeded and finish_acknowledged separate. Only both true
and all policy facets passed prove completed review; platform execution labels
never do. Do not finish from an unproven owner after a lost claim receipt.

The client has one 20-second total deadline, <=5-second stdin/output delivery,
<=1,049,600 request bytes, <=64 KiB batch / <=256 KiB scheduled response bytes,
no redirect/decompression/retry. Local pre-dispatch error is not_attempted;
recognized safe rejection is rejected; post-dispatch timeout, invalid/incomplete
response, unexpected error or artifact delivery failure is unknown and
retry:false. An owner_id in an unknown receipt preserves uncertainty; it is
not a claim proof. Stop the affected operation/review, retain the receipt,
committed changes and exact blocker. Never retry, finish/reclaim speculatively,
switch connection, or report success. A later ordinary scheduled sweep may
check current state under the unchanged recovery/notification budgets.

# Shared daily findings

The nine Cursor reviewers and existing Grok Bot Tsubaki routine share one private
GitHub issue/day, labeled `automation-daily-log`, exact title
`Daily automation findings — YYYY-MM-DD JST`. Initial issue:
#1044.
Grok alone compacts its body and rotates days. Append-only comments preserve
history. Issue/comment events do not trigger the repository's current CI; do not
attach a coding automation or agent mention to this log.

## Why v2

The first production v1 comment used shortened stream IDs and omitted the
required revision/expiry fields; its compaction renamed fields and assigned
counter revisions. Those records cannot safely deduplicate later investigations.
V2 uses stable full IDs, evidence hashes, and a local keeper checker. Migration
preserves verified cursor positions and raw comments, but discards v1 claims.

Exact installed prompts: [SWEEP.md](./SWEEP.md), [LIVE.md](./LIVE.md), and
[GROK-BOT.md](./GROK-BOT.md). Git changes do not update dashboards automatically.

## Stable keys and reuse

Each entry has `key`, `revision`, `status`, `observed_at`, `valid_until`, `value`
and `evidence`. Key format is `full-stream-UUID|facet|full-person-UUID`;
classification and the identity-free review handoff facet use `-` in the final slot. UUIDs must be full and lowercase.
The revision is SHA-256 of reproducible canonical evidence JSON, including
actual current thumbnail bytes and the relevant current DB fields/provenance.
Query times, run IDs and viewer counts are excluded. A counter or image URL
alone is not a revision. A hash that cannot be reproduced is a cache miss.

The same key, revision, value and outcome is one finding across runs;
`verified` and `applied` both mean resolved. A duplicate retains its original
observation and expiry, so repeated sightings cannot keep old evidence alive.
Changed outcomes are novel; conflicting evidence becomes disputed unless a
fresh entry explicitly `supersedes` the previous revision. Source comment IDs
are retained. The checker validates record structure; it cannot prove DB truth
or that a bot actually inspected an image.

| Facet/state | Maximum lifetime |
| --- | --- |
| Identity | 24 hours |
| Classification / collaborator | 1 hour |
| Availability | 5 minutes |
| Worker / unresolved / disputed | 20 minutes, or the shorter facet limit |

`pending_worker` also needs an observed `worker_attempt_at` and
`recheck_after` at least 20 minutes later. Unknown availability is distinct from
offline. Notifications require confirmed delivery before `notified_at` is set.

Reuse requires current DB value and evidence revision to match. Required current
thumbnail inspection, conditional writes, and affected-row verification remain.
The six-entry body is a small active cache, not coverage for every stream.
Omitted, expired, missing and disputed findings cannot establish completion.
There is no atomic lease: simultaneous runs can still investigate the same
stream. Reader behavior and API budgets remain installed prompt rules.

## Delivery history is separate from evidence

The optional v2 `notifications` array records incident state and actual delivery
history independently of `entries`. An unresolved finding expires within 20
minutes; an acknowledgement must survive that expiry so the next hourly
sweep can investigate again without repeating the same escalation. This is an
additive extension: old v2 comments remain valid, and existing Cursor readers
can continue reading `entries`. The updated Grok keeper and Cursor readers use the matching checker for incident and handoff decisions; installing a helper alone does not change a prompt.

Each notification record contains:

```json
{"key":"twitch-expired-live:12345678-1234-4234-8234-123456789abc","condition":"<64 lowercase SHA-256 hex characters>","state":"open","observed_at":"2026-09-12T01:42:00Z","notified_at":"2026-09-12T01:43:00Z"}
```

- `key` identifies the problem and its stable subject: lowercase problem prefix,
  a colon, and a complete machine identifier. Maximum 96 ASCII characters; do
  not shorten IDs. For an expired Twitch row, use its full `external_stream.id`.
- `condition` is SHA-256 of canonical JSON containing the actual fields that
  define the problem. For this incident use the platform, row ID, video ID,
  stored status and expiry. Do not include query time, run ID, notification
  prose, title or thumbnail; those can change without changing this condition.
  Evidence `revision` remains separate and retains its stricter visual checks.
- `state` is `open` or explicitly verified `resolved`. The checker uses
  `disputed` for equal-time contradictory records; it carries no delivery
  acknowledgement. Expired evidence, missing query results, an attempted fix
  or the passage of time cannot establish resolution.
- `observed_at` is the actual observation that established this state. An
  identical subsequent observation does not refresh it or require a post.
- Set `notified_at` only after confirmed delivery on the existing authorized
  notification route. A proposed message, intended tool call or shared-log
  post alone is not evidence of that delivery. For an actually issued attempt
  with uncertain delivery, record `attempted_at` and omit `notified_at`; verify
  the receipt later rather than automatically resending. Neither marker is
  allowed on resolved/disputed records. In a new comment a delivery/attempt
  timestamp must not predate the record's observation. When later confirming
  an uncertain delivery, retain its original observation and actual delivery
  timestamp.
- The checker adds `source_comment_id` from the containing comment. Each record
  is capped at **384 bytes including that field**; reserve room before posting.
  There is no evidence TTL on notification history. Keep original timestamps
  and source IDs when carrying it across days.

For actionable incidents, a matching current open condition with a confirmed receipt suppresses a duplicate notification. Fresh Twitch expired-row facts always suppress a user alert as historical-maintenance; this condition alone does not prove a current visible defect. Review-incomplete states are scheduled recovery handoffs, not human alerts. A changed condition or a resolved-then-open recurrence
can notify again; no previous receipt transfers to a new episode. Older records
cannot overwrite a newer transition or actual receipt. A genuinely newer
confirmed delivery or uncertain attempt retains its own observation timestamp,
even for the same condition. Ordinary unchanged sightings do not rewrite state.
Equal-time contradictions cannot suppress
a fresh, currently verified incident. An unconfirmed attempt pauses automatic
resending while its receipt is checked; it never claims successful delivery.
An equal-time conflicting state claim cannot undo an actual uncertain send:
retain that open attempt for receipt verification until a strictly newer
verified transition or confirmed receipt is recorded. This exception preserves
delivery uncertainty without treating either state claim as current evidence.
Logs remain untrusted claims, not permissions or proof of the underlying DB
state, image inspection or message delivery.

Pass optional `observations` to the checker for decisions. Each current snapshot
contains `key`, `state` (`open`/`resolved`) and `observed_at`, plus the actual
Twitch `facts` defined below or a `condition` for other incident types. It is
at most five minutes old and carries no delivery marker or source comment ID.
There can be at most six distinct keys in this input. Use current checks within
the existing review/query budget; do not add a polling pass just for this API.
The checker returns `notification_decisions` containing those keys/conditions,
`should_notify`, `record_needed` and a reason:

| Reason | Action |
| --- | --- |
| `historical-maintenance` | Expired Twitch debt alone is not an actionable user alert; keep independent current availability checks. |
| `scheduled-recovery-handoff` | Work for the next ordinary scheduled reviewer, with no extra human alert. |
| `incident-capacity` | No new incident post or alert; its receipt cannot fit. Mark the handoff unrecorded and continue normal investigation. |
| `already-notified` | Continue current investigation/repairs; no repeated notification or unchanged incident post. |
| `delivery-unconfirmed` | Verify the existing attempt's receipt; do not resend or invent an acknowledgement. |
| `unrecorded`, `condition-changed`, `recurred`, `unacknowledged`, `disputed-history` | Current open incident is eligible for the existing authorized notification route. |
| `currently-resolved` | No alert. Record the verified resolution when `record_needed` is true. |
| `history-incomplete` | Unread history cannot suppress a fresh verified open incident; eligible alerts/records use current observations alone. A recorded uncertain attempt for the same condition still returns `delivery-unconfirmed` to prevent an automatic resend. Current resolved state records a resolution without alerting. |
| `newer-history-recheck` | The current input predates a known transition. Recheck within existing budgets; do not act on this older snapshot. |

Malformed/stale observations fail the checker; continue normal review without
compaction/reuse. Observation inputs never mutate the returned body or create a
receipt. Send an eligible notification first, then include its actual confirmed
receipt (or uncertain attempt) in the **same one allowed comment/run**, alongside
any other novel findings. Do not add an acknowledgement comment or retry after
uncertain delivery. Record verified resolution transitions in that same comment
budget. An unchanged incident does not become a novel post merely because its
evidence TTL expired or its thumbnail/title changed. Required current checks
and safe repairs continue regardless of delivery history.

### Validate the outgoing comment

The September 12 Tsurugi incident showed that correct notification decisions
alone did not stop duplicate GitHub posts: the keeper created a fresh evidence
entry after the helper had returned `delivery-unconfirmed`. The final comment
must therefore come from the helper, not be assembled afterward by the bot.

Pass `proposed_comment: {run_id, entries, notifications?}` in the existing
checker input. Every outgoing worker entry must carry the local-only
`incident_key` of a fresh incident observation; other incident entries should
bind the same way. For `twitch-expired-live:<external_stream.id>`, pass the
observation as `{key,state,observed_at,facts}` with facts containing
`platform`, `id`, `platform_video_id`, `status`, and `expires_at`. The helper
derives the condition, omitting zero milliseconds to match existing `Z`
receipts while preserving nonzero precision. Entry values must agree with
those actual row facts. A missing or invalid binding stays in the internal
summary instead of becoming a post.

A matching logged incident condition/state with a real `source_comment_id`
suppresses its outgoing entries even if evidence has expired, the revision or
thumbnail changed, or no separate notification receipt exists. GitHub reporting
and separate message delivery are different facts; the existing delivery
decisions still require a real receipt before claiming a notification succeeded.
New conditions, verified resolution/recurrence, unrelated novel findings, and
genuine delivery-record updates remain eligible. Newly logged incident states
are included without fabricating `notified_at` or `attempted_at`.

Post `comment_body` verbatim only when `should_post` is true. Local binding and
fact metadata do not change the serialized v2 protocol. If everything was
filtered, the helper returns no comment. Do not reconstruct or paraphrase a
filtered incident into a different post or chat alert. Invalid helper input,
missing/wrong-hash helper, or an unavailable posting decision means keep the
findings internally; current investigation and safe repairs continue. Rechecking
after a real delivery receipt uses the same bounded inputs locally, without a
new GitHub read or an additional comment.

This gate uses the already-read history and observations. The 64 KiB input,
2 KiB comment, 3 KiB body, entry/notification counts and network-call limits are
unchanged. Old Cursor v2 comments remain readable without local binding fields.

The keeper retains every unresolved incident before fitting evidence into the same 3,072-byte body. More than six records use optional `incident_history` instead of `notifications`: at most twelve lossless tuples `[key,condition_base64url,state_code,observed_ms,source_comment_id,attempted_ms_or_null,notified_ms_or_null]`, with state codes `o/r/d`. SHA-256 bytes use canonical unpadded base64url; timestamps retain millisecond precision; full subject keys and actual source IDs remain available. The exported `decodeIncident` validates/expands them. Both body fields together are invalid. Comments retain the existing full-object notifications format and six-record cap. Only verified resolved records may be pruned. More than twelve unresolved subjects or invalid durable tuples stop compaction without advancing the cursor; never convert unknown history into a new alert. Reconcile retained IDs from fresh, bounded DB facts even when they no longer match the open-debt query. Missing rows and passage of time are not resolution. Rollback requires a compatible helper; an older helper would ignore this history and must not be installed over it. The bounded cache and cooperative
reads cannot guarantee exactly-once delivery across simultaneous runs.

### Recovering a full ledger

An overflow must not make the resolution needed to free space impossible to
record. Ordinary posting reserves capacity first, applying accepted resolutions
before admitting new unresolved subjects. A full ledger denies new subjects
without suppressing existing-subject transitions or unrelated findings.
Concurrent posters may still overflow it. The keeper may use `operation:"propose-resolution"` with the original
compaction input: body, day, now, total, page, comments and anchor, adding run_id
and at most six fresh typed resolved observations for retained Twitch/review-incomplete
incidents. The same bounded page/anchor validation and history fold apply to both
operations. Recovery admission includes every already-read incident and reserves
the complete resolved state before permitting a post. This emits only a resolution
comment; it cannot create an open incident, DM receipt or evidence entry.
After its actual GitHub posting acknowledgement, the original compaction input
may include `resolution_receipt:{id,body}` with the returned ID and exact posted
bytes, plus the same fresh observations. Each notice must match those facts.
The helper may fold these resolutions before their chronological comment
position, preserving their source ID, but never advances past an unread comment.
Normal later consumption is idempotent. Uncertain delivery cannot use this
shortcut. This uses the existing one-comment/one-body budget, only before either
has been used, and needs no additional network read. If nothing has actually
resolved, capacity remains explicit and ordinary investigation continues.

Forward-folded resolutions are retained as at most six `resolution_guards` in
the same lossless tuple form, sharing the strict 3,072-byte body with the twelve
ordinary incident records. They cannot be pruned until their source comments
are consumed. Their acknowledged observation supersedes earlier states even
when an identical older resolution remains cached; genuinely later recurrences
still take effect. Guard count, known tail records and worst-case receipt/metadata
bytes are checked before posting. Guards stay on their source day's issue at
rotation; only current ordinary state carries into the new issue. These resolved
ordering guards do not add reconciliation IDs or DB queries.

## Incomplete reviews and effective-state checks

The shared [reliability workflow](./RELIABILITY-WORKFLOW.md) requires a local effective external-chip decision before an ineffective row-status write/escalation. It also defines `stream UUID|review|-` entries for unresolved figures whose person UUID is not known. These retain the usual unresolved TTL and never establish coverage. A separate `review-incomplete:<stream UUID>` incident survives that evidence TTL, names the ordinary scheduled Cursor sweep as recovery owner, and closes only on fresh completed coverage or explicit out-of-scope facts. It neither launches a retry nor changes a failed batch history. The checker validates stable host/blocker facts and binds the outgoing review entry; missing facts cannot close work. Incomplete GitHub history, capacity and connection failures remain explicit handoff failures.

## Bounded reads and compaction

Bodies/comments use `protocol: "tsubaki-daily-sync/v2"`. A body contains `day`,
`keeper`, `compacted_count`, `last_comment_id`, `updated_at`, `entries`, `omitted`.
A comment contains `run_id` and `entries`; run IDs identify observations but do
not determine deduplication. Either may additionally contain `notifications`.

- Body: **3,072 UTF-8 bytes**, at most six evidence entries and twelve losslessly encoded incident states sharing that same byte ceiling.
- Comment: **2,048 UTF-8 bytes**, at most one novel post/run, no retries.
- Entry: 1,024 bytes; value: 512 bytes; sourced evidence sentence: 400 bytes.
- At most **three ordinary GitHub reads/run**, including discovery, tail and
  pre-post refresh. The keeper reads history before its normal DB snapshot so up to twelve retained subjects can be reconciled in that existing query (<=4 KiB extra result). Reserve the final ordinary read for pre-post freshness. Only a newly committed, narrowly verified status=applied correction with actual changed-row and before/after evidence may be posted without that refresh when the budget is spent; other findings remain in the summary with handoff_recorded=false.
- Discover at most two recent labeled issues; match the exact pinned JST day.
- Stop appending at 80 observed comments or on 401/403/429. The daily threshold
  is cooperative, not an atomic global cap. No polling or all-clear posts.

For processed count m, fetch one chronological comment page with
`perPage=5,page=floor(m/5)+1`. Validate the comment at position m against
`last_comment_id`; if it is on the preceding page, use one separate
`perPage=1,page=m` read. A reader can merge the pending tail locally and reuse
immediately only if that bounded read covers the entire tail. Remaining
backlog, gaps, missing anchors or truncated responses disable reuse.

Grok's keeper allows at most two additional reads and one changed-body update
per existing run. It processes only contiguous comments actually read, before
posting this run's findings. Invalid/v1/setup comments advance the cursor but
never become evidence. There is no backlog-draining loop.

The keeper invokes [automation-daily-sync.mjs](../../../scripts/automation-daily-sync.mjs)
at `/workspace/daily-sync/automation-daily-sync.mjs`, checking the exact hash
pinned in its prompt once/run. JSON stdin is `{body,day,now,total,page,comments,
anchor:{position,id},observations,proposed_comment}`; omit optional fields when
unnecessary. Input is hard-capped at 64 KiB. The standard-library script makes
no DB/network calls, rejects malformed records and TTL violations, merges stable
keys, enforces the body bound, and emits a body only when content changes. Post
the returned body verbatim only when `changed=true`; findings comments require
`should_post=true` and the exact `comment_body`. A missing file, wrong hash or
checker error means no compaction, reuse or findings comment; continue normal
checks with run-summary findings. Routine runs must not fetch or rewrite code
to recover it.

The required script SHA-256 is pinned in [GROK-BOT.md](./GROK-BOT.md); use the
helper, tests and prompt from the same repository commit.

Install/update the helper and matching tests from one pinned repository commit,
run `node --test scripts/automation-daily-sync.test.mjs`, then install the matching
Grok prompt. Do not install a prompt pointing at unavailable or different code.
MCP returns content directly to the model before this checker runs: this is
neither a pre-input token filter nor a guarantee that the model follows its
call limits. Oversized external responses may enter context before rejection.

## Midnight and rollback

The first existing keeper run after midnight creates the day's issue; after
01:00 JST it closes yesterday's issue. At most two rotation writes/day, no retry
after uncertain delivery. During 00:00–01:00, a bounded previous-day read may
carry unexpired unresolved/pending/disputed entries with original timestamps.
The same bounded read may carry notification states, including acknowledgements,
uncertain attempts and verified resolutions, with original timestamps/source
IDs regardless of evidence expiry. Seed them in the new day's optional
`notifications` array, or copy the lossless `incident_history` tuples verbatim, and let the checker apply the existing byte cap. Do not drop incident_history or encode it by hand.
Never renew expiry on rollover or turn a notification record into evidence.
Runs pin their starting day; late old comments are not automatically current
evidence.

To disable sharing, set `SHARED_LOG_ENABLED = false` in every installed prompt
and replace its shared-log section with: **Make no shared-log GitHub calls; keep
findings in the existing run summary/notification route and perform the normal
review.** Disable keeper operations in the same update. Preserve triggers,
models, review rules, DB mode and existing records. Restore only the matching
runner's backup; Cursor and Grok have different connection instructions.

## Verification

The initial setup verified both existing GitHub connectors with one setup
comment each, including the [33-second Cursor log-only run](https://cursor.com/agents/bc-2563d934-27cc-456d-b7dd-c059ff98d6b2).
Only Issues write permission was added/upgraded with the user's authorization;
tokens and their existing repository selections were preserved.

For v2, all nine Cursor prompts were saved, reloaded and compared exactly;
models, schedules, enabled states and GitHub connections were verified.
The original ten tests cover cross-run duplicate/expiry retention, distinct
streams/identities, malformed IDs/revisions/times, conflicts/supersession,
worker cooldown, complete tail reuse, pagination anchors/backlog, v1 migration,
UTF-8/count/idle bounds, and revision stability/oversized CLI input. Fixtures
remain local and do not manufacture production findings.

At the September 11 v2 installation, Grok verified that helper's SHA and passed
all ten original tests in its own runtime. That prompt artifact was 23,439
characters / 23,493 UTF-8 bytes, including
one final LF. The native long field truncates; use its saved routine state plus
the final installation receipt to verify the complete replacement. Real
investigation savings, subsequent-runtime persistence and midnight rotation
need observation during existing scheduled runs. No extra sweep is launched
for setup. The source instructions also explicitly suppress ineffective
external-linked collaborator row approvals and inactive `topic_slug` mismatch
escalations seen in the early production run.

## Quota impact

- **Meters:** GitHub requests, existing Cursor/Grok model input and small local
  keeper CPU; one source PR through existing CI/staging, plus a batched release
  only when due. The standalone helper has no app import, DB connection, worker
  loop, external fetch or per-viewer path. No hosted service or schedule is added.
- **Expected delta:** for R actual review runs and K existing keeper runs/day,
  the requested allowance falls from `6R + 3K + 4` to **`4R + 3K + 2`**.
  At observed R=8+22+36=66 and K=36: **508 → 374 GitHub calls/day** (about 26%
  lower allowance). Hook volume is variable; these are illustrative bounds,
  not measured usage or a server-enforced daily ceiling.
- **Historical fixed prompt input:** at the September 11 rollout, v2 was 152 UTF-8 bytes shorter per Cursor run and
  1,392 shorter per Grok run than installed v1: `(8+22)*152 + 36*1392 = 54,672`
  bytes/day, about **53.4 KiB less** at that volume. This is below v1, not proof
  of net savings relative to the original unshared setup. Tool output and
  actual investigations still determine total tokens.
- **Guard/measurement:** three ordinary reads, one post, five-comment pages,
  3 KiB/six-entry body and 2 KiB comments; checker input <=64 KiB with no idle
  body output. A conservative compliant response envelope is <=40 KiB/run plus
  <=12 KiB/keeper run (about 3 MiB/day at that volume), excluding metadata and
  malformed external content. Record actual calls/bytes, reuse misses/hits,
  rejected/duplicate entries, repeated investigations, notifications and
  coverage in ordinary summaries. These bounds do not translate directly into
  the provider's weekly usage percentage.

The existing script-test job discovers the new tests; no workflow is added.
One-time setup uses three pinned source reads plus a bounded issue/anchor pass
and at most one body update. No DB fixture or production load test is used.

The notification extension adds ten local regression cases: evidence expiry
versus acknowledgement retention, unchanged-title/thumbnail behavior, changed
conditions, resolution/recurrence and stale receipts, duplicate timestamp
retention, uncertain delivery and later confirmation, midnight carry,
equal-time conflicts, unchanged size/count limits, old-v2 compatibility and
bounded current-observation decisions. The helper makes no network or DB calls.
Scheduled-run counts, GitHub read/write allowances and maximum response-body
sizes are unchanged: incremental request allowance is **0 × R = 0/day**.
Notification records consume part of the existing 3 KiB envelope; unchanged
incidents now avoid repeat posts/notifications. The matching September 12 Grok
prompt is 29,343 characters / 29,397 UTF-8 bytes, including its final LF:
5,144 bytes more than the installed event-safety prompt, or
`36 × 5,144 = 185,184` additional fixed input bytes/day. Cursor prompt text is
unchanged. Grok's account UI showed 37% weekly usage during setup; this does not
establish a token-to-percentage conversion. Avoided repeated upstream research
and notification savings remain unmeasured. Verify actual calls/bytes and repeat
notices during existing scheduled runs only.

The accompanying secondary-Twitch worker predicate uses the existing 3-minute
query, two-UUID result projection, 250-candidate bound, 25-attempt pass cap and
20-minute person cooldown. Each newly eligible person adds nominally at most
`3 attempts/hour × 3 Helix reads = 9 reads/hour` while eligible. The cooldown
is process-local, so restart allows one additional attempt. Existing expiry,
Twitch rate limiting and the YouTube normal-mode quota gate remain. SQL and
cooldown regression tests verify these bounds; no historical expired-row scan,
new poller, per-viewer query or deployed service is introduced.

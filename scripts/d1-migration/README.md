# Full database transfer foundation

This document records the offline foundation built before the October 2026 D1 cutover. For the current architecture, see the [project README](../../README.md).
The catalog fixture contains metadata from the 2026-09-27 capture plus the offline
0101–0104 staging deltas documented below. It contains no table rows, passwords
or function bodies. It covers 77 application tables / 647 columns, one view
and 59 functions. Supabase-managed Auth/Storage/platform schemas stay excluded.

Expected failures, recorded before implementing the transfer helper:

- Unrecognized types, source schema drift, missing/extra columns, noncanonical
  values, invalid UTF-8, unsafe integers and malformed JSON fail before dispatch.
- UUIDs and UTC timestamp microseconds round-trip; bigint and embedded JSON
  integers never pass through a lossy JavaScript Number conversion.
- PostgreSQL arrays retain null entries. Non-unit lower bounds or multiple
  dimensions fail explicitly rather than silently changing the data model.
- Source pages and D1 statements have row/byte/parameter limits. Over-limit
  payloads are withheld, never silently truncated. Full export requires a
  single repeatable-read source snapshot and a separately admitted budget.
- A receipt and all rows commit in one D1 batch. Failed inserts leave neither
  partial rows nor a receipt. Duplicate receipts with different content fail.
- Replaying an acknowledged chunk performs no write. An uncertain batch is not
  retried automatically; the next admitted attempt first reconciles the receipt.
- Snapshot/catalog identity and per-table hash chains prevent mixing exports.
- PostgreSQL functions, triggers, permissions, nonportable indexes, business
  constraints and cross-Auth cascades remain visible as pending runtime work.
  A successful transfer is never evidence that those behaviors have been ported.

Tests use local workerd/D1 with synthetic data. `createStorageFixture` provides
only an isolated storage/type fixture; its output MUST NOT be deployed as the
application schema. Runtime constraints and query/writer ports are separate
required work. No helper reads env files, opens a provider connection, creates a
cloud resource, schedules work or changes a site binding.

Quota impact:
- Meters: none for the helper or its local tests. It runs only when explicitly
  invoked and has no hosted entry point or background caller.
- Expected delta: zero recurring hosted calls; no database export/import/deploy
  is activated by this change. Capturing the metadata used two bounded,
  read-only queries with 1.5 MiB conservatively charged to local evidence.
- Guard/measurement: bounded pages and prepared statements; local D1 integration
  verifies replay, rollback and recovery without provider requests. Any full
  export/import needs its own finite source/D1/storage ledger before dispatch.

Local commands use Node 22 or newer. The PostgreSQL source-copy tests start
disposable PostgreSQL 17 instances. Set `TSUBAKI_PG_BIN` to the PostgreSQL 17
`bin` directory for a nonstandard installation. Point `TMPDIR` outside a Git
worktree for the private copy and rollback artifacts. These suites are not
part of the default CI job because the full local workerd suite can take about 45 minutes. Run them before every review, staging sync and
cutover step; `pnpm test:d1` runs them one file at a time with the hosted
limits guard.

```sh
pnpm test:d1
node --import ./scripts/d1-migration/d1-limits-preload.mjs --test scripts/d1-migration/<suite>.test.mjs
node scripts/d1-migration/cli.mjs inspect scripts/d1-migration/fixtures/application-catalog.json /tmp/d1-contract.json
node scripts/d1-migration/cli.mjs prepare scripts/d1-migration/fixtures/application-catalog.json /private/path/page.json /private/path/chunk.json
```

The `--import` preload (also loaded by `pnpm test:scripts`) makes local D1
reject statements hosted D1 refuses at prepare time but Miniflare runs: a SQL
function with more than 32 arguments, more than 100 bound parameters, or a
statement over 100,000 bytes (`d1-hosted-limits.mjs`). Build wide JSON objects
with `d1JsonObjectSql` (`packages/db/src/d1/json-object-sql.ts`), not one
`json_object` call.

Outputs are created exclusively with mode 0600; existing artifacts are never
replaced. Inputs must be regular files no larger than 2 MiB and valid UTF-8.
Malformed JSON errors do not print the supplied data. Do not commit data pages
or prepared chunks: application rows can contain personal data and machine
credentials. The CLI prints only counts and hashes.

A page supplies `snapshotId`, exact `catalogHash`, `table` (for example
`public.stream`), zero-based per-table `sequence`, `previousHash` (`null` for
sequence zero), and `rows`. Each row has every source column, represented as
PostgreSQL text or null. `createExportQuery` builds that projection, including
UTC microseconds and array dimensions. A timestamp or date it cannot represent
exactly (infinite, BC, beyond year 9999) is emitted as an explicit marker that
`prepareChunk` refuses with a `TransferValueError` naming the table and column,
with the key hashed; it is never exported as NULL or as another year.

The operator tool `copy-run.mjs` (see `docs/runbook-d1-full-copy.md`) now runs
the whole copy: one read-only repeatable-read snapshot with statement and lock
timeouts, a catalog drift gate inside that snapshot, an explicitly admitted
source byte budget with a socket-measured ledger, streamed page files with hash
chains, a manifest of page references (no row data) with per-table and
whole-copy hashes, resumable import through a binding or the signed transport,
and streamed verification under a write freeze. Over the signed transport the
freeze and its release are SQL files the operator applies; verification proves
them read-only. Writer draining, backend switching and cutover are not part of
it and are not implemented here.

The reverse direction exists only for rollback path R2 and only for the current
Pacific quota day: `rollback-carry-over.mjs` (see
`docs/runbook-d1-rollback-carry-over.md`) reads today's quota, daily-job and
notification rows from D1 (one SELECT-only batch through the signed transport)
and merges them into PostgreSQL in one transaction. It is not a reverse copy.

`prepareChunk` validates the page and produces bound D1 INSERTs. A batch has at
most 1,000 rows and defaults to a 256 KiB canonical payload limit; the absolute
limit is 1.9 MB. Each SQL statement has at most 100 parameters/100,000 bytes.
Oversized rows need an explicit payload-storage design; this tool cannot split
or discard a field. Non-finite/signed-zero floats and unusual PostgreSQL array
bounds are reported for an explicit conversion decision.

`beginImport` and `applyChunk` accept an explicitly supplied D1 binding; they do
not obtain credentials or dispatch by themselves. Receipts are local import
control data, distinct from the provider-usage ledger. `applyChunk` regenerates
SQL from validated values, checks the active snapshot/catalog and receipt, and
commits the new receipt and rows in a single batch. Every row uses INSERT, so a
conflicting existing key fails the whole batch. With a guard (the copy tool
always passes one) the import identity records the import-time schema hash it
begins under, and the identity INSERT and each chunk's receipt statement refuse,
in the same write, unless the identity has that hash and none of the named
post-import triggers exists. Unknown outcomes stop; a later
admitted call first reads the receipt. Final content/FK verification is still
required even when every chunk has a receipt. Never run these against the live
roster pilot or an application database that already contains active data.

`catalog.sql` is the bounded metadata query, provided for repeatability only.
It does not read table rows or function bodies, and withholds its result if the
serialized catalog exceeds 512 KiB. Executing it requires a fresh quota
admission; tests and the CLI do not execute it on a provider.

The application-schema port is also local and incomplete. `schema.mjs` compiles
77 STRICT application tables, defaults, keys, foreign keys, portable indexes,
scalar/array checks and the quota-report view from explicit source-pinned
entries in `schema-ports.json`. It refuses output by default while behavior is
unresolved; `allowIncompleteForLocalTests` is solely for the integration fixture.
(Since 2026-10-01 every item is resolved by the readiness ledger and the default
output succeeds; an unknown new behaviour still refuses.)
It does not install a schema. Pending work includes PostgreSQL procedures and
triggers, Unicode uniqueness/search, the account-URL guard, authorization and
Supabase identity/deletion propagation. The `app_auth_identity` fixture models
an application identity reference; it does not copy or replace Supabase Auth.

`packages/db/src/d1` provides generated SQLite bindings for every captured
column and an explicit native-binding client. It imports no PostgreSQL driver
or application PostgreSQL schema. `generate-schema.mjs --check` detects drift
from the catalog and current public TypeScript property names. `createD1Db`
requires a supplied binding, does not look up credentials and has no fallback.
Interactive transaction callbacks fail before execution; callers must be ported
to an atomic D1 batch. Date/boolean/JSON DTOs, int64 safety and PostgreSQL NULL
ordering are checked against actual local D1. JSON writers use PostgreSQL's
canonical spacing, UTF-8 key ordering and decimal number notation so existing
byte checks do not change meaning. All application callers still need wiring.

The native `youtube-quota.ts` exports the same three shared accounting helpers
as the PostgreSQL module. Each call uses at most one SQL request. The existing
Pacific-day argument, cutover date and ordinary/status separation are retained;
search is already part of ordinary and is never added twice. Missing control,
read errors and integer overflow deny work. Observation increments are atomic;
ambiguous writes propagate without retry. These helpers do not replace the
separate atomic API admission, dispatch receipt, claim or lease procedures.
The parity test executes the existing PostgreSQL helper and the tracked
`youtube_accounted_units(date)` function, checking its definition fingerprint
against the captured live catalog before comparing native D1 results. No web
or daemon caller uses these helpers until the full runtime port is integrated.

Additional failure modes recorded before these implementations are exercised in
`schema.test.mjs`, `adapter.test.mjs` and `youtube-quota.test.mjs`: missing-parent
and cascade/SET NULL behavior, scalar checks against PostgreSQL, malformed
calendar dates, Unicode JSON byte accounting, atomic-batch rollback, a rejected
interactive callback, cutover ledger selection, concurrent usage increments,
and unknown accounting outcomes. Local output is evidence for these behaviors
only; it does not establish full migration, performance or hosted cost parity.

The native stream ingestion port executes lifecycle decisions and all mutations
inside one D1 transaction. `prepareChannelSnapshot` validates a bounded snapshot
and returns a time-bound command; `applyChannelSnapshot` submits it once. Keep
that exact prepared command until the outcome is known. The short-lived receipt
returns the original counters after a lost acknowledgement without repeating
history, notification or viewer effects. Reusing an operation id with different
content fails atomically. UUIDv7 binds the original issue time, so replacing an
expired command's timestamp is rejected. Restored commands are revalidated
against the canonical input contract before dispatch, even when their hash is
valid. No automatic retry is performed.

The schema installer includes the explicit `ingest-schema.mjs` protocol. Its
source-function fingerprints must match the captured catalog. It maintains
status/history/outbox/viewers together, with the existing strict/legacy YouTube
rules, protected hides, exact retained microseconds, primary-platform profile
ownership, once-per-JST-day media refresh, Twitch orphan handling and physical
no-op updates. Notifications are queued only; this code never sends Discord
messages or calls a platform API. New viewer samples use a monotonic microsecond
tiebreak when the D1 clock has not advanced, avoiding collisions from its
millisecond clock resolution. Imported timestamp values are not rewritten.

Ingestion admits at most 1000 streams and 1 MiB of input. A receipt keeps only a
hash, time and small result after the atomic transaction; input and temporary
state are cleared before commit. At most 4096 receipts may exist; commands expire
ten minutes after their original issue time; receipts retain that same deadline,
including permitted clock skew. Each batch prunes at most 256 expired receipts. Capacity
or expiry fails rather than creating an unbounded queue. A large archive import
must use bounded partial snapshots and explicitly skip orphan reconciliation.
The existing poll frequency, external API admission and caller-owned lease/
cadence transactions are not activated by this library. Their D1 ports and
application integration remain required before hosted rollout.

The ingestion integration suite executes the actual PostgreSQL writer and its
fingerprint-checked lifecycle functions alongside actual local D1. Its clock
substitutions are test-only so boundary tests are repeatable. It verifies
concurrent calls, lost acknowledgements, late-failure rollback, receipt bounds,
no-op writes and the maximum request. A first version scanned input arrays
quadratically: the 1000-row unchanged case read 2,016,084 rows in local D1.
Direct ordinal lookups reduced that to 16,084, with five receipt-related writes
and no stream-row rewrite. The initial insert read 16,082/wrote 14,005 rows,
including indexes/history/receipt. These are local test metrics, not a hosted
bill or a claim of full-site performance parity. Production admission still
requires the complete measured writer mix, other tables and remaining indexes.


The native poll protocol now claims a due, active and approved exact platform
link with one conditional D1 statement. Only the committed owner may call the
provider. It retains the existing 45-second lease and 30/120/300-second cadence;
D1 callers always use leases because an interactive transaction cannot span
provider HTTP. It is not a replacement for YouTube API quota admission.

`prepareOwnedPoll` binds the snapshot (or a known adapter/quota/data failure) to
that exact owner and identity. `applyOwnedPoll` uses the same bounded ingestion
receipt table, with no second persistent journal. Its final batch statement
checks ownership and database time again, then commits the cadence update and
lease release with the snapshot. Invalid ownership creates no receipt or data
change. Replaying an acknowledged operation returns its original result without
changing a replacement worker's lease. Failure settlements advance only the
attempted timestamp, preserving the previous successful timestamp and interval.
Never settle an ambiguous snapshot with a newly issued failure command; recover
the original receipt first. Missing acknowledgement rows after reported writes
are unknown outcomes, not denied claims or permission to send another request.

Local integration compares eligibility and cadence to the actual PostgreSQL
helpers, including exact microsecond due/expiry boundaries. It exercises twelve
competing claims, identity changes, failed acknowledgements, final ownership
expiry and late cadence failure with complete rollback. A maximum 1000-stream
completion reads 16,091 and writes 14,008 rows in local D1, including indexes and
history. Those measurements exclude its earlier claim and future receipt cleanup.
The actual full writer mix, routine small snapshots and remaining index changes
still need measured quota admission before connecting any hosted caller.

Native worker selection and WebSub database operations are also available in
`worker-queries.ts` and `websub.ts`. Selection preserves the ranked due queue,
YouTube allowance, tie order and due count in one query, capped at 100 candidates.
It returns the declared Date DTO for `last_polled_at`; database eligibility still
uses the complete stored timestamp. Selection alone grants no provider admission.

Inbox insertion retains the existing platform/video dedupe, including a confirmed
null result for duplicate delivery. The generic stream drain selects at most 50
ordered events and uses one atomic batch for coalesced nudges/settlement. It leaves
clip-only and shared events pending and preserves the 30-minute orphan grace.
Already-null nudges perform no physical write. Callback signature verification,
challenge responses and the provider-facing HTTP routes remain to be connected.

Subscription verification preserves the one-hour solicitation window, approved
clip ownership, accepted topic URLs and five-day requested-lease ceiling. One
conditional statement records the topic and lease together. A two-statement
prototype could cross the time window and commit only the lease; the regression
now passes with an atomic trigger. Two private transient subscription columns
(`__recording`, `__lease_expires`) default to inert during full source import and
are cleared before commit. Their bookkeeping adds one registry cleanup write per
accepted callback; include it in hosted accounting. Source columns and the full
migration transfer contract remain unchanged.

Inline WebSub snapshots reuse the bounded ingestion receipt, verify the exact
link identity and atomically publish cadence. They retain an ordinary poll's
lease and do not mark a successful full poll. Lost acknowledgements replay the
same receipt, and late cadence failures roll back all snapshot effects. Local
integration runs the actual source due selector, stream drain, verification
policy and ingestion helpers against PostgreSQL and real local D1. These modules
are still inactive; API admission/status, renewal/clip processing, all remaining
application paths, full transfer/restore and hosted verification are required.

Native YouTube admission and status writes are now available in
`youtube-admission.ts` and `youtube-status.ts`. They remain disconnected from
application callers. Strict accounting is already active in the source system;
a migration must retain its control generation, frame and daily counters, and
must never use a legacy rollback. The native functions preserve the existing
50,980 background / 6,020 status / 57,000 combined ceilings and independent
100-search ceiling. No new API allowance or observer cadence is introduced.

Admission uses one three-statement atomic D1 batch: insert a private transient
command, read its compact receipt, and finish with a database-clock fence that
removes the command before commit. Concurrent callers share the existing daily
ledger and status frame. There is no persisted/replayable permit, write retry,
refund or provider call. Failed, missing, lost, aborted or late acknowledgements
cannot authorize HTTP; a possibly committed debit remains spent. Background
permits keep the existing single-use `YouTubeDispatchAuthorization` guard.

Pacific bounds use the runtime IANA time-zone data, cached for one day, and SQL
checks its own clock against those bounds. A skewed application calendar fails
closed. The two-minute adjacent-day charges, 23/24/25-hour days, first-second
status gate, ten-second absolute frame expiry, fallback cadence and maintenance
rules match the original PostgreSQL functions. Selection probes at most 101
eligible known videos and returns at most 100 with at most two API attempts.
One materialized owner dictionary avoids a measured quadratic projection scan.

Status application atomically preserves positive start/end evidence, exact
microsecond timestamps, editorial/no-show hide rules, history and notification
deduplication. It does not change metadata, viewer samples or poll freshness.
Repeated observations retain sequential lifecycle effects. The input is capped
at 100 observations / 64 KiB; private command/item rows are cleared before the
final commit. Final expiry or any write failure rolls back every effect.
Maintenance completion must match the original generation/frame and deadline;
it cannot change mode or open a generation.

Local Worker/D1 tests execute the original PostgreSQL admission, wire,
application and maintenance functions as the comparison oracle. They include
concurrent quota/frame contention, reset/DST boundaries, missing control,
commit failures/ambiguity/timeouts, 100-video rotation and transitions, timestamp
rounding, hides and complete rollback. The combined migration suite has 112
passing checks. A first ordinary admission measured 44 reads / 9 writes; the
100-video single-owner status claim measured 1,151 reads / 13 writes and
2,167 JSON response bytes. A 100-distinct-video transition measured 2,312 reads /
1,405 writes; 100 duplicate observations measured 1,025 reads / 316 writes.
These are local D1 measurements, not hosted billing or full-site performance.
At 51,080 background/search admissions per day, 9 writes each would be 459,720
writes/day (~13.8 million/30 days), before status, ingestion, indexes, cleanup
and all other application work. Budget the complete workload before activation.

Still required: native feature-specific prepaid claims (watch, comments,
reverse collaborators and refresh budgets), the operator mode barrier,
renewal/clip processing, actual caller wiring and authorization, consistent
full transfer/restore, exact-head review, hosted behavior/performance/cost
acceptance and authorized production cutover. Passing these local contracts
does not make the full migration ready or complete.


Feature-specific D1 claims now keep eligibility, source-defined cooldowns,
private feature limits and shared YouTube admission inside one atomic batch.
Comments retain 300/day and the strict 75% threshold, including approved visible
clip sources. Reverse discovery retains 20 cache lookups, 20 search calls and
60 ordinary calls; cache-only lookups remain independent of provider pause.
Host claims return at most 24 scheduled videos and retain their two-minute
cooldown. Direct watched-video claims retain their twenty-minute cooldown and
persisted host/viewer priority. Both consume the same 1500/day watch allowance,
YouTube refresh total of 5000 and viewer subset of 500. Twitch refresh keeps
512 total / 48 viewer requests. Day reset never clears future-dated usage.

A shared-admission refusal aborts the feature budget and watch lease together.
Ordinary feature refusal retains the original cooldown and singleton seeding,
without charging another feature allowance after nested refresh refusal. The
only caught business error is the exact native shared-denial constraint marker;
unknown, missing, lost or late acknowledgements remain errors, with no automatic
retry or refund. The final database-clock fence applies to standalone cache/
refresh reservations and denied watch commands as well as HTTP permits. A
refresh reservation by itself does not authorize a YouTube HTTP request. Its
viewer argument must come from trusted persisted priority, not a visitor input.

The host query materializes the distinct relationship set once and pins the
existing external-stream owner index; the direct-video path uses the existing
platform/video unique lookup. Local plan and read-count evidence protects
against scanning all unrelated scheduled videos once per collaborator. These
helpers do not change polling cadence, create a provider request or add indexes.

The D1 operator mode setter preserves exact generation compare-and-swap, the
verified-drain requirement, maintenance recovery, strict-accounting prohibition
on legacy rollback, and the original Pacific 00:02–00:10 initial activation
window after a pause at least 35 seconds before reset. Initialization refuses
more than 1000 live rows. It preserves current counters while pruning only
history older than 90 days. Its final five-second database fence rolls back
control, initial evidence and pruning together. Lost acknowledgement is unknown;
inspect the committed generation before issuing another command. This library
neither verifies an operator's identity nor proves that producers are drained;
the authorized operator caller must do both before activation. No public route
or deployed caller is connected to it.

Both integration suites run the actual tracked PostgreSQL functions in PGlite
alongside real local workerd/D1, using synthetic data and a test-only clock.
The captured definition fingerprints detect source drift. Current production
strict control/ledgers must be transferred intact; migration is not permission
to rerun an initial cutover, reset quotas or return to legacy. These local ports
remain one incomplete part of full application integration, authorization,
consistent transfer/restore, review and hosted behavior/performance/cost gates.


Native worker renewal now selects the same shared 50-row queue as the existing
PostgreSQL policy: expiring leases first, NULL-first retry fairness, verified
publisher-topic repair, and the same strict microsecond boundaries. PostgreSQL's
UUID hash is reproduced with bounded 32-bit SQLite arithmetic, preserving the
existing one-hour floor plus deterministic zero-to-ten-minute jitter. An atomic
conditional stamp rechecks identity, approval and current eligibility; concurrent
passes cannot authorize duplicate subscription requests. Only the existing
verification callback may update the actual lease or topic.

The real `runWebsubRenew` caller accepts an explicit storage implementation.
`createD1WebsubRenewalStore` connects that caller to native selection/stamping;
its default remains PostgreSQL until the full migration is ready. No global
flag, provider call, binding or environment value is changed. Integration tests
execute the actual worker with local D1 and a synthetic hub, covering committed
stamps before POST, the existing 50-selection/three-failure circuit, concurrent
passes, shutdown and lost acknowledgements without PostgreSQL fallback. The
existing default-store execution tests also remain required. Hub acceptance is
not evidence that the hub verified a lease or delivered a real upload.

Native clip recovery preserves the existing persistent 300-unit total and
100-unit sweep subset, the strict 75% shared-accounting threshold, Pacific-day
reset and future-day denial. Each call allows at most 20 units; the caller's
existing per-channel counter, parent/process budget and shared YouTube admission
still apply. A reservation alone never permits HTTP. Unknown acknowledgement
retains spent capacity, and a later parent refusal does not refund it.

The native clip inbox limits the global oldest queue to 200 approved-owner rows
and retains the source plan's clip-only-before-shared processing order. A single
batch reads those narrow DTOs and coalesces shared stream nudges. It settles
nothing until the existing feed/attribution decision supplies the completed or
expired IDs. Settlement is bounded to 200 IDs; replays leave the original
processed timestamp unchanged and perform zero writes. No feed, enrichment or
revalidation request is made by these storage helpers. Full clip ingestion and
its application wiring remain pending.

Local metrics: a 500-channel renewal fixture returns 50 rows / 5401 JSON bytes
with 15,500 D1 rows read and no writes. At the unchanged default 30-minute cadence
that is 744,000 reads/day, plus existing startup and manual runs; it is not a
provider-wide daily ceiling. The 200-event clip fixture reads 1608 rows and writes
two rows including the coalesced nudge's index; its DTO is about 61 KiB. Recurring
usage must include actual queue occupancy, other worker activity and the final
transport. These are local measurements, not hosted billing or full-site cost
acceptance. No additional index, background task, subscription or hosted call
is introduced by the inactive migration implementation.

The clip ingestion entry points (`ingestClipEntries`, `ingestClipChannel`, and
`backfillClipChannelProfiles`) accept an explicit `ClipIngestStore`.
`createD1ClipIngestStore(binding)` uses native D1 with the existing parsers,
classification, approved-collaborator/title rules, source-platform matching and
provider admission callbacks. PostgreSQL remains the deployed default.
A new clip and its talents commit in one two-statement D1 batch; a fresh
command-local UUID prevents a concurrent unique-video loser from attaching its
attribution to the winning row. An unacknowledged or late commit is an error,
with no automatic retry; the next ordinary read reconciles the unique video.
Native lookup errors cannot become final non-roster rejections. Confidence
writes retain PostgreSQL `real` precision and its returned decimal values.

Native inputs are capped at 50 entries, 256 KiB per record / 1 MiB per input,
500 talents and 200 profile candidates. Roster cache reads use bounded narrow
projections and reject overflow. Each native operation retains a one-second
caller deadline; D1 cannot cancel a dispatched write, so the caller must retain
an unknown outcome. Reuse a store within a sweep and reset its caches at the
existing sweep boundary. No cadence, API quota, view-count refresh, source
export or hosted activation is added.

`node --test scripts/d1-migration/clip-ingest-runtime.test.mjs` executes the real
worker functions against PGlite and local Miniflare D1 with synthetic provider
responses, rejects PostgreSQL fallback in the native branch, and tests atomic
failure/concurrency, classifier refresh/no-op, moderation preservation, Twitch
sources, approved talents, quota deferral, lost/late acknowledgements, bounds,
manual language, profile omissions and float precision. A 50-new-clip fixture
measured 153 database operations, 406 read rows and 501 written rows; a repeated
unchanged pass uses two queries and only the existing channel timestamp write.
These local figures are not hosted billing or a full-workload budget. The outer jobs now have the native integration below; runtime activation and
full-data/hosted acceptance remain pending.


`createD1ClipJobsStore(binding)` supplies the actual `runSweepClips`,
`drainClipPushes` and `runPollClips` functions with native selection, quota
snapshots, recovery reservations, inbox settlement, channel stamps/demotion and
maintenance. Share one store across these jobs so the existing 30-second quota
cache, local allowance and recovery locks remain shared. Constructing the store
creates no service, timer, provider request or environment switch. Default
production wiring still selects PostgreSQL. The actual YouTube adapter's
central per-attempt admission and worker startup cutover are separate gates.

RSS still runs when optional API quota is exhausted. The existing channel,
concurrency, spacing, fallback-slot, cooldown, daily quota and push retry bounds
are retained. Native ingestion without an explicit budget now obtains its
optional quota reader from the native store too, avoiding a PostgreSQL quota
read inside an otherwise native flow. The default PostgreSQL quota policy and
cache are implemented by the same injected-reader factory.

Orphan repair retains the original 500 maximum after matching a local source,
with host/approved talents and source attribution in one atomic two-statement
batch. A 500-host-link local fixture measured 7,008 read rows and 2,500 written
rows; collaborators add links and must be counted in the final workload budget.
Title revisits retain the existing 20,000 total eligibility cap, using projected
200-row/256KiB keyset pages. Each restoration rechecks the exact title and
eligibility while atomically adding links and making the clip visible; dry-run
writes nothing. No schema, index, private command table or migration is added.

The real job tests are in `clip-jobs-runtime.test.mjs`. Synthetic RSS, YouTube,
and cache-invalidation transports exercise normal/denied recovery, committed
reservation ordering, shared allowance/cache, source ownership and push deferral,
licence demotion, aborted work, cross-platform/approved-only repair, duplicate
and failed/unknown batches, post-join repair limits, paginated title matching and
concurrent editorial changes. PostgreSQL factories throw in the native job
branch. Remote D1 transport, daemon storage startup wiring,
remaining discovery/backfill/tools and application readers/writers still require
full migration integration and hosted acceptance.


### Worker YouTube quota runtime

`createD1WorkerQuotaRuntime(binding)` supplies the existing singleton YouTube
adapter with native committed admission, legacy accounting, shutdown drain and
cached quota snapshots. `installWorkerYouTubeQuotaRuntime` registers one runtime
before producers start. The entrypoint uses the same registration with the
PostgreSQL runtime until the complete migration is ready; this does not activate
D1 or supply a remote binding.

`createQuotaAccounting` preserves the independent accounting owner, 30-second
write wait and fixed five-second shutdown grace. Strict attempts debit before
HTTP and never also write the legacy success ledger. Legacy successful responses
keep their aggregate upsert. Lost outcomes never retry or refund; D1 writes
cannot be canceled by ending the caller's wait.

`node --test scripts/d1-migration/youtube-runtime.test.mjs` executes the real
singleton adapter/client with local D1 and synthetic HTTP. It checks native
commit before fetch, key rotation, separate search accounting, failed-request
debits, legacy success-only observations, exhausted/paused/missing controls,
feature denial, concurrent last-unit admission, unknown/late acknowledgements,
abort boundaries, accounting lifetime, shutdown and cached snapshots. The
PostgreSQL factory throws in the native cases. Two strict adapter requests
measured two atomic batches, 80 read rows and 16 written rows locally; midnight
boundary charging and other workload require their existing separate accounting.
This is not hosted billing or a full-runtime acceptance result.

### Private daemon connection to native D1

The Render daemon cannot use an in-process Workers binding. The native
`@tsukimi/db/d1/remote` client sends prepared statements to the existing web
Worker's `/api/internal/d1` endpoint, which executes its fixed `APP_DB` binding.
It preserves `all`, `run`, `first`, ordered `raw` results and atomic `batch`.
The endpoint is closed unless `D1_WORKER_ENABLED=1`, the exact
`D1_WORKER_ORIGIN` and `D1_WORKER_NAMESPACE` match, a private
`D1_WORKER_SECRET` is configured and `APP_DB` exists. None of these bindings,
secrets or flags is activated by this change. Configuration and regenerated
Worker environment types belong to the later reviewed deployment gate.

The daemon secret is 32 random bytes encoded as 64 lowercase hexadecimal
characters. It grants application database read/write authority on this one
binding; never give it to browsers, authenticated site users, subtitle runners
or reviewers. Their restricted server APIs are separate migration requirements.
HMAC covers protocol version, exact URL, namespace, request ID, timestamp and
body. A request expires after 30 seconds, allowing at most five seconds of
future clock skew. This is freshness checking, not durable replay protection:
keep the credential private, disable intermediary/application POST retries,
and reconcile uncertain writes using the existing domain receipts. No nonce
ledger, new service or extra D1 query is added.

Only a single SELECT, INSERT, UPDATE, DELETE or WITH statement is accepted per
prepared statement. DDL, PRAGMA, transaction commands and multi-statement SQL
are rejected. Values are bound, with explicit binary transport and strict UTF-8
validation. Requests and responses are capped at 4 MiB; batches at 100 statements,
each statement at 100,000 SQL bytes and 100 parameters. Reads use the primary
binding, without replica sessions or transport caching. The client has a fixed
maximum 30-second wait; existing domain deadlines can end their own wait sooner.
Stopping a wait cannot cancel an already-dispatched D1 write.

The response echoes the request identity/namespace and preserves native result
metadata. Invalid, lost, oversized or late responses cannot report success or
trigger automatic retries. Errors omit private SQL and values; the existing
shared-quota business refusal is the sole explicit error-code mapping.
Responses are always private/no-store and never authorize through cookies/CORS.

`node --test scripts/d1-migration/remote-runtime.test.mjs` uses the actual Worker
router (only the unrelated OpenNext response is a fixture), real local workerd
and D1, and the Node client. It checks typed values, binary/null/UTF-8 fidelity,
raw column order, immutable binding, batch rollback, signatures and scope,
byte/count/SQL limits, native metadata, response loss/expiry, error redaction,
public routing and closed/unconfigured states. Actual YouTube admission is
exercised across this connection before a synthetic HTTP dispatch. No hosted
call is made. Full daemon assembly, full-data staging and real latency/CPU/cost
acceptance remain required.

Cloudflare documents the Workers binding as its data-plane interface and the
REST API as a management interface. The shared management API limit is
1,200 requests per five minutes; the daemon connection avoids consuming that
management allowance. References: [D1 query interfaces](https://developers.cloudflare.com/d1/best-practices/query-d1/),
[API limits](https://developers.cloudflare.com/fundamentals/api/reference/limits/),
[atomic D1 batches](https://developers.cloudflare.com/d1/worker-api/d1-database/).

### Actual full-snapshot polling on native storage

`createD1PollStore` supplies the existing worker's `pollOneChannel`,
`pollNextBatch` and stream WebSub drain with native storage and an explicitly
supplied shared quota snapshot. This is the full-snapshot lane only. The main
`runPoll` daemon still uses its current startup until status, classifier,
maintenance and other producers are migrated and assembled together.

The real executor retains its quota pacer, twenty-candidate default, two
concurrent fetches, provider timeout, classifier wake and visible/stats cache
invalidation decisions. Native polling always uses a committed 45-second lease,
including when the PostgreSQL compatibility flag is off. One conditional claim
precedes provider HTTP; one atomic receipt batch applies the snapshot and
cadence afterward. Each SQL phase has the existing ten-second poll wait bound.
Selection and drain are one native operation each, with no PostgreSQL fallback.

Known provider/quota failures and local snapshot-validation failures advance
attempt cadence without marking success. A stale or replaced lease prevents
snapshot and cadence effects. Once an apply is dispatched, errors and unknown
acknowledgements never create a replacement failure command or an automatic
retry: the original receipt and normal claim/cadence fences remain authoritative.
Stopping a wait cannot cancel an already-dispatched write.

`node --test scripts/d1-migration/poll-runtime.test.mjs` exercises the actual
caller/executor against local workerd D1 with synthetic provider snapshots and
a PostgreSQL factory that throws. It covers both platforms, concurrent claims,
expired/replaced/disapproved ownership, attempt/success timestamps, malformed
snapshots, rollback, lost acknowledgements, shutdown, selection/concurrency,
quota isolation, classifier/cache decisions and shared inbox ownership/caps.
The fixture advances both the simulated database clock and receipt creation
clock; production keeps its database-clock defaults.

A local twenty-channel batch measured 41 operations, 1,678 rows read,
500 rows written and 29,906 response bytes. These are fixture measurements, not
hosted performance or total cost; the simulated-clock table adds fixture reads.
At the default cadence, the deliberately
loose zero-duration envelope is 17,280 ticks/day times (two tick operations plus
40 channel operations), or 725,760 operations/day, before other workloads.
Actual provider admission, eligible channel counts and elapsed runtime reduce
that envelope. Aggregate workload/cost and hosted latency must be verified
before activation; no new binding, environment switch, schedule or deployment
is enabled by this change.

### Actual known-video status runtime

`createD1YouTubeStatusRuntime` connects native frame admission, monotonic status
application and maintenance completion to the existing worker controller. Its
provider client/parser, key selection, clock, waits and cache invalidation use
one shared runtime factory with the current PostgreSQL default. Construction
starts no loop and changes no database mode or deployed setting.

Reconciliation authority is an explicit optional claim argument. The maintenance
command forwards it through both the clock-bootstrap claim and the future-frame
claim, for either storage implementation. The same original frame deadline owns
the final completion acknowledgement; creating native storage cannot turn a
normal maintenance-mode probe into dispatch authority.

The controller retains common 30-second frames, first-second SQL admission,
100-ID/50-per-request limits, sequential requests, one-second claim/complete and
three-second provider/apply waits inside a ten-second frame. Fallback stays at
300 seconds. Failed or unknown debits are not refunded; unknown applications
remain degraded until committed roster evidence resolves them. Overflow and
partial provider results cannot satisfy complete coverage or maintenance recovery.

`node --test scripts/d1-migration/youtube-status-runtime.test.mjs` runs the actual
frame, scheduler, reconciliation command and YouTube client/parser against local
workerd D1. Provider HTTP and external revalidation are synthetic; the PostgreSQL
factory throws. It exercises cardinality, prepayment, duplicate frames, unknown
acknowledgements, expiry, ownership/generation changes, malformed/partial results,
shutdown, database-clock mapping across wall offsets, key rotation, fallback and
bounded maintenance. Controlled clock defaults exist only in the fixture.

A 100-ID frame where every video transitions measured two database operations,
3,464 rows read, 1,418 written and 3,475 response bytes locally, with two synthetic
provider requests. This includes fixture clock reads and is not a claim that
100 transitions recur every frame. The existing maximum is 2,880 frame claims
per 24-hour day (3,000 on a 25-hour day), at most one apply per frame with new
evidence, plus bounded clock/recovery probes. The 6,020 charged status-unit cap
and all shared provider limits remain unchanged. Full workload cost, transport
latency and hosted acceptance remain required before assembling/activating the
complete native daemon.


The actual scheduled-stream repair caller now accepts an explicit native D1
store. Its quota-free retirement, by-ID selection, per-channel partial snapshots
and final hide/backoff preserve the saved PostgreSQL function and visibility
policy. Retirement changes at most 200 rows; selection and completion accept
at most 50 IDs. The same atomic completion batch rechecks current status,
channel eligibility, hide provenance and mode before hiding omitted videos.
SQLite GLOB preserves PostgreSQL's case-sensitive Twitch schedule prefix.
Unknown acknowledgements propagate without retries. PostgreSQL remains the
deployed/default store until complete native daemon assembly.

`scheduled-repair-runtime.test.mjs` compares the catalog-pinned PostgreSQL
function to real local workerd D1, then executes the actual worker caller with
a forbidden PostgreSQL factory and synthetic provider responses. It covers
strict time/visibility boundaries, 200/50 limits, all supported modes, missing
control, atomic rollback, concurrent completion, lost acknowledgements, no-show
rescue, unrelated live-stream preservation, cancellation and provider failure.
Fixture result order is only asserted where the source defines it; selection
ties have no invented UUID ordering. No provider or hosted data call occurs.

Quota impact: local/inert addition, zero deployed usage. Once assembled, the
existing 15-minute cadence implies 96 sweeps/day, each with at most one 50-ID
provider lookup under shared admission and at most 53 native DB operations
plus the existing quota snapshot. Mutation/response limits do not bound rows
scanned; the full-data hosted cost gate remains required. No new schedule,
retry, connection, service or production activation is added.


The actual classifier candidate, HTTP-admission and persistent-guard helpers
accept an explicit native input store. Candidate ordering, UTC backlog
eligibility, model-specific blocks, pre-LIMIT cooldown exclusions and Date
hydration match their PostgreSQL queries. A JSON bind carries up to 2,500
excluded UUIDs without exceeding D1's 100-parameter limit; descriptions are
returned intact. Native batch size is bounded at 1,000 (normal daemon 5 / CLI 20).

Each Gemini/Gemma attempt reserves one fixed-row counter update before HTTP.
The existing 500/1,500 Pacific-day limits and denial caches remain shared with
the PostgreSQL caller. Database time validates IANA 23/24/25-hour day hints;
unknown/late acknowledgements retain their debit and cannot authorize HTTP.
The existing real classifier retry, fallback, parser and exhaustion behavior
are exercised with synthetic HTTP in classifier-input-runtime.test.mjs.
Persistent safety/exhaustion guards use store-scoped probe/hydration caches,
preserve fractional TTL microseconds, and never shorten an exhaustion expiry.

Quota impact: no deployed activation or provider calls. Eventual admission
replaces existing SQL with one native operation per attempted HTTP request,
up to 2,000 successful reservations/day; denied budgets recheck at 5 minutes and
outages at 1 minute. Candidate selection stays one query per dispatched tick,
with existing idle backoff. Full-data indexed cost and 4 MiB response limits
still require validation. The atomic writer described below is now verified
locally; complete native daemon assembly remains unfinished. This input store
is not a full native classifier or database cutover.


Prepared classifier collaborator matching is checked against actual PostgreSQL
queries and pg_trgm with `node --test scripts/d1-migration/collaborator-match-runtime.test.mjs`.
The shared verifier accepts an explicit immutable, projected name catalog.
Its lane priority, host/org/approval exclusions, exact-first twenty-candidate
shortlist, substring boundaries, aliases/handles and0.40 confidence threshold
remain shared with the PostgreSQL path. PostgreSQL UUID argument spellings
are normalized before comparisons. Catalogs are capped at1MiB,512 channels,
2048 platform links,8192 external identities,128 aliases/row and64KiB/string;
invalid Unicode or excess data fails without truncation.

`generate-text-profile.mjs` regenerates the local PGlite0.3.14/PostgreSQL17.5
C.UTF-8 oracle profile. The regression compares all1,112,063 supported nonzero
Unicode scalars and576 representative word pairs, including multibyte legacy
CRC trigram compression and float4 rounding. The compact profile avoids relying
on the JavaScript engine's Unicode version, contextual sigma or expanding
case mappings. References: [pg_trgm](https://www.postgresql.org/docs/current/pgtrgm.html),
[PostgreSQL17 implementation](https://github.com/postgres/postgres/blob/REL_17_STABLE/contrib/pg_trgm/trgm_op.c).

The matcher itself is inert preparation. The atomic writer below supplies its
bounded current catalog and verifies freshness inside the write transaction.
Before activation, the hosted source text profile still requires attestation.
Do not reuse the prepared catalog as a stale approval cache. Source top-score SQL has no tie-breaker; the prepared
path chooses the smallest UUID among equally scored rows. Full data transfer,
writer assembly, hosted cost/performance and the full migration remain pending.


### Atomic classification, collaborator and event writes

`createD1ClassificationWriter` prepares a bounded command and commits it in one
native D1 batch. The actual classifier tick uses the same extracted write
boundary for its existing PostgreSQL transaction. Collaborator policy and
matching remain shared; the native path ports the four event grouping lanes
with explicit queries. Counters and external-stream refresh candidates become
visible only after the transaction succeeds.

Database-maintained generation, catalog and graph revisions fence the original
stream text, host handles, approvals, existing links and event peers against
concurrent changes. The names cache is reused only at the same generation and
catalog revision. Pending/rejected external identity maintenance, unchanged
updates, viewer counts and poll timestamps do not invalidate it. Approved-name
changes do. Caller objects and dates are copied before asynchronous reads.

The indexed target comparison does not return stream descriptions a second
time. SQL withholds an oversized name catalog before response transfer. A plan
is bounded by 64 reads, 4 MiB aggregate response bytes, a 1 MiB name catalog,
128 collaborators, 50 precedent names per external and 1,000 peer candidates.
The grouping prefilter preserves the pinned PostgreSQL Unicode ILIKE behavior
before LIMIT; exact tag/bracket matching and existing grouping thresholds still
apply. A new event includes at most the target plus 1,000 peers.

Each original command has a UUIDv7 timestamp, payload hash and at most 1 MiB
payload. New writes must start within 15 seconds of preparation; exact-command
recovery remains available for 10 minutes. At most 4,096 receipts are retained,
with up to 256 expired receipts cleaned in an existing commit. Outcomes are
bounded to 8 KiB and validated before SQL. A lost or malformed acknowledgement
propagates with the original command; there is no automatic retry or new ID.
Classification, links, event creation, membership, timing, revisions and receipt
all roll back together. Rejected links and existing manual classifications keep
the source conflict behavior.

`node --test scripts/d1-migration/classifier-write-runtime.test.mjs` compares
the actual PostgreSQL writer with local workerd/D1, including Unicode matching,
confidence boundaries, rejected conflicts, grouping priorities, host dominance,
24-hour boundaries, a full 1,000-peer batch, concurrent edits, rollback, replay,
input mutation and response/receipt bounds. The saved PostgreSQL identity guard
is verified against the captured source-function fingerprint. The full suite
also exercises scheduled repair with revision-trigger writes included in D1's
change totals; RETURNING remains the evidence for affected streams.

Quota impact: this implementation and its tests make no hosted provider calls
or deployments. It preserves the existing classifier cadence and 500/1,500
model-attempt admission limits. Local fixtures measured 12 operations, 5,505
response bytes, 97 read rows and 17 written rows for three writes with one name
catalog change; the 1,000-peer case measured 6 operations, 133,585 response bytes,
11,046 reads and 4,021 writes. These include synthetic fixture bookkeeping and
are not production estimates. Full assembly must keep planning near D1 or prove
transport cost; 2,000 uncached 1 MiB catalog transfers/day would not demonstrate
savings. Native startup, external identity/temp-stream maintenance, remaining
application paths, hosted source-profile attestation, full data transfer and
hosted performance/cost verification remain required before activation.

### Active external-live demand and lease queue

Permanent external-live mode bypasses the legacy temporary-page resolver. Its
actual shared `requestExternalLive`, `claimExternalLive` and
`admitExternalTwitch` helpers now accept an explicit `NativeExternalLiveQueue`.
`createD1ExternalLiveQueue` supplies that interface without a PostgreSQL
executor. This does not activate the daemon or implement resolver completion.

The account view retains source primary/secondary selection, approval and
empty-ID fallback. Event requests and viewer requests remain separate. Viewer
interest coalesces at the existing twenty-minute request/check/attempt floor;
it cannot change event priority, leases, failures or the next-check deadline.
Trusted events renew one-hour interest, retain two-minute successful-attempt
and twenty-minute failure floors, and reset pointers, lease, archives and
revision when the account changes. Unexpired archive work retains source order
and does not renew an expired original-broadcast retry.

Persisted collaborator, changed-host-status and identity-update triggers use
the same event rules as the captured PostgreSQL functions. Hidden hosts,
unapproved channels and rejected links cannot create eligible event work.
The schema compiler pins the four source function fingerprints. The following resolver port also supplies the shared archive-preservation and
legacy-observation triggers. Request updates use that same normalization path,
including exact timestamp expiry.

A claim atomically chooses at most 25 Twitch or eight YouTube accounts (#1363; four before), with
trusted events first, then the oldest due work. Current account/approval,
interest, pending archives, host visibility and strict three-minute lease
expiry remain checked. The result retains exact bigint revisions as text.
A malformed or lost acknowledgement propagates without retry and does not
authorize provider I/O; already committed leases remain held.

Each demand or claim is one three-statement D1 batch with a 2 KiB request,
64 KiB result and one-second database execution window. SQL checks the result
bound before mutation can commit. Successful commands leave no command-history
row. Twitch admission reuses the existing native shared refresh ledger, with
512 total and 48 viewer reservations/day; no new budget or reset is introduced.

`node --test scripts/d1-migration/external-live-queue-runtime.test.mjs` exercises
the actual shared helpers against local workerd/D1 and the catalog-fingerprinted
PostgreSQL functions/claim query. It covers viewer/event distinctions, signals,
account changes, archive order, 25/8 caps, large revisions, concurrent claims,
lease expiry, rollback, unknown acknowledgements and shared-budget refusal.
The synthetic 25-account Twitch claim measured one operation, 627 read rows,
30 written rows and 10,300 response bytes; four YouTube accounts measured one
operation, 207 reads, nine writes and 2,154 response bytes; at the eight-account
cap (2026-10-03) one operation, 265 reads, 13 writes and 3,896 response bytes. Fixture bookkeeping
is included; these are not full-data workload or hosted billing estimates.

Quota impact: no hosted queries, provider requests, exports, deployments,
services or timers in this checkpoint. Eventual operation replaces the existing
thirty-second queue checks: at most two claim batches/wake (5,760/day at
24 hours) and the existing bounded demand/signal writes. Provider cadence and
ceilings are unchanged. Historical finalization, discovery, web authorization and complete
daemon assembly remain required before activation, followed by the full-data
transfer, review, hosted correctness/performance/cost and cutover gates.


### External-live resolver completion and observation writes

The actual `finishExternalLive` helper accepts an explicit
`NativeExternalLiveFinisher`, supplied by `createD1ExternalLiveFinisher`. The
PostgreSQL transaction remains the default. The D1 implementation projects and
captures its input before dispatch, then executes one atomic three-statement
batch. Account approval/key, control, exact bigint revision and the original
unexpired lease are checked inside that transaction. Unknown acknowledgements
propagate without retry; an expired final execution fence rolls back all effects.

Native observation triggers reproduce the source reviewer-broadcast effects as
well as effects caused by the resolver itself. Revisions, existing due refresh,
newer broadcast/evidence protection, detected-host ownership, visibility and
six-hour windows remain part of the same write. Twitch recovery retains exact
broadcast identity, original retry expiry, the newest five pending records in
source order, existing playable VOD identity and historical collaborator links.
Growing archives do not end an independently confirmed live broadcast.

SQLite cannot rewrite `NEW` before a table CHECK. The archive port therefore
normalizes and checks within one trigger statement, protected against its own
recursive update. No intermediate row can commit. Both JSON shape and the
five-record/1 KiB PostgreSQL byte bound apply after normalization, including
account replacement and sixth-record retention. Byte accounting retains decoded
UTF-8, JSON separator spaces, exact numeric decimal scale and exponent expansion;
it does not round numeric tokens through JavaScript or SQLite floating point.
Read normalized state after the statement: a raw SQLite `RETURNING` projection
can precede AFTER-trigger normalization and is not a receipt for the final row.
The resolver returns its dedicated command receipt instead.

SQL timestamp comparisons retain six digits. Decisions originally made through
JavaScript `Date` use the same three-digit projection. Time shifts preserve the
fraction instead of allowing SQLite to round across a second boundary. The
differential harness configures PostgreSQL timestamp strings and compares the
full stored precision, not a millisecond-truncated snapshot.

Bounds: 200 supplied provider records, 256 KiB projected request, one boolean
receipt, five archive recoveries, five ended-video reconciliations, at most 512
candidate collaborator bindings and a five-second execution fence. The binding
limit counts current eligible hosts and matching archive-recovery links;
unrelated historical collaborations do not consume it. Empty recovery slots
perform no bookkeeping writes. Provider calls remain outside the transaction.

`node --test scripts/d1-migration/external-live-finish-runtime.test.mjs` runs the
actual PostgreSQL transaction and definition-pinned source triggers against
real local workerd/D1. Fixtures cover live/scheduled/offline/unavailable results,
concurrent or stale evidence, restarts and delayed archives, ownership conflicts,
rollback, original leases, bigint overflow, caller mutation, timing boundaries,
JSON bounds, historical versus active binding limits and uncertain receipts.
No PostgreSQL executor exists on the supplied native finisher.

Quota impact: no hosted query, export, provider API call, deployment or recurring
job is added or activated. This replaces existing completion writes when the
full daemon is assembled; original provider budgets and refresh cadence remain.
Synthetic measurements and exact checks are recorded in
`output/d1-database-migration-2026-09-27/external-live-finish-validation.json` in
the primary checkout. They are not a full-data performance or cost verdict.
Historical finalization, actual resolver/daemon startup, discovery, remaining
web/writer/Auth paths, consistent full transfer/restore, full-scope review, hosted
verification and recoverable cutover remain required.

### CR Cup scheduled discovery (0118) and early-stopped claims (#1363)

Migration 0118's schedule and account list are ordinary copied tables with
their two CHECKs ported (an opening before 1952 is refused). The web hint
(`request_external_live_cup_start`) and the worker's opener
(`open_external_live_cup_windows`, reached through the shared
`openScheduledCupWindows`) are each one atomic three-statement command with a
one-second execution fence; the cadence trigger keeps 0117's AFTER UPDATE
rewrite with a three-minute candidate. `releaseExternalLive` hands back
claims a stopped pass never started, as one atomic command (at most 32
claims). Unknown acknowledgements throw and are never retried.
`docs/d1-migration-attestations.md` ("CR Cup scheduled discovery (migration
0118)") records the five bounded differences; the decision on them is pending
(2026-10-03) and must be recorded there before this port merges.

Suites: `web-external-live`, `external-live-finish-runtime`,
`external-live-worker-runtime`, `external-live-queue-runtime` and `schema`
(one file at a time, with the hosted-limits preload). Measured locally among
5,000 rows of each kind, fixture clock reads included, one round trip each: a
granting hint command 63 rows read and 13 written; the opener for 25 listed
accounts 524 read and 131 written on the granting call, 140 and 6 on a replay,
and 64 and 4 outside a window. Outside a window all four writes are on the
command row: its insert, the trigger's update, the final update and the
delete. `external-live-finish-runtime` bounds the opener's writes at 200, 8
and 4.

The catalog refresh moves `NATIVE_CATALOG_HASH` to `05868f14…` (the
2026-10-06 refresh for 0119/0121 then moved it to `886ddfdd…`; the G5 staging
copy at `05868f14…` needs a re-copy under it). The web
backend's `verifyIdentity` answers 503 `storage-unavailable` for a D1 imported
under any other catalog, and the copy tool's plan refuses with `catalog-drift`,
so a rehearsal or cutover needs a fresh import under this catalog. The Oct 2
staging rehearsal's import recorded `e5820dc7…`. That hash had already been
replaced by the 0116 and 0117 ports, so the rehearsal database was stale
before this port too.

Quota impact: no hosted query, export, deployment or recurring job is added
or activated (`APP_DATABASE_BACKEND` is unset and the native daemon does not
run). When the native daemon runs, the opener replaces the PostgreSQL
call the YouTube pass already makes every 30 seconds. `runPeriodic` arms
each run `CURSOR_REVIEW_INTERVAL_MS` (30 s) after the previous one completes,
so there are about 2,880 calls a day at most. Outside windows that is about
2,880 round trips, 184,000 rows read (64 per call) and 11,520 rows written
(4 per call) a day. A 45-minute window replaces about 90 of those calls with
one granting call and replays: about 7,200 more rows read and 300 more
written for 25 accounts. The writes are about 2.5% of the 459,720
writes/day estimated above for background admissions. The release replaces
the existing PostgreSQL release (one atomic command, at most 32 claims, only
on a pass that stopped early). Provider cadence, the 5,000-unit live-refresh
ledger and the 25-account bound are unchanged.

## Current staging source integration (0101/0102)

The target fixture now contains76 application tables/637 columns and59 functions.
`fixtures/application-catalog-provenance.json` records the original captured
catalog hash, both migration hashes, and the saved production0101 receipt used
for offline derivation. All three0101 bodies and its pretty-printed host trigger
match that receipt. The new0102 archive ledger and function are derived from
current staging SQL; this is not a fresh production catalog capture. The original
provider evidence is unchanged. Full transfer must re-attest actual source state.

Before porting, the current-source regression run failed on startup deadlines,
claim priority/projection, deferred results and new Twitch admission. Native
queues now select active/event, trusted archive, current viewer, then viewer
archive before LIMIT25 (YouTube4), with due-time fairness within each tier.
The returned order follows source viewer/archive/id order. Startup timing uses
only persisted approved visible live-host starts; late corrections and exact
ten-minute/30-second boundaries are covered. Deferred results keep original
evidence/destination and consume normal failure backoff while releasing leases.

The separate native Twitch reservation commits the UTC4096 total,256 viewer and
512 archive subsets atomically in one three-statement batch. Four worst-case
HTTP units remain charged on uncertain acknowledgements. All denial reasons,
date rollover/future dates, concurrency, late final fence and no-refund behavior
are compared with the actual0102 PostgreSQL function. Legacy refresh callers
retain512/48. Constructors remain inactive until full worker assembly and
full-scope review/hosted gates pass. No provider call or deploy was used here.

## Historical recordings and actual live worker runtime

`createD1ExternalLiveRuntime` composes the native queue,completion,history and
refresh allowance with the daemon's supplied native quota snapshot. The actual
`drainExternalLive` and `refreshExternalHistory` accept this explicit store;
default startup remains PostgreSQL until all worker/writer paths are assembled.
The actual YouTube provider adapter must use the same native quota runtime;
constructing this store is inert and does not register,connect,or enable it.

Historical work keeps the existing24 original recordings per20-minute sweep,
strict2-hour ended-host window,approval/binding rules,video/channel validation
and persisted attempt cooldown. Claim/finish each use one atomic three-statement
D1 batch with a1-second final fence,4KiB command and64KiB claim response bound.
Final writes recheck original lease,registered account,control,status and expiry.
They cannot redirect a newer current broadcast or invent an end from private,
foreign,missing,failed or scheduled provider evidence.

The saved source oracle `fixtures/external-history-source.ts` is byte-identical
to70b23de4's original PostgreSQL worker,with its SHA pinned by the integration
test. Tests compare that actual worker plus source SQL functions to nativeD1
and execute the real Twitch/YouTube adapters over simulatedHTTP. Native shared
YouTube admission precedes every simulated request. Tests cover the current
four Twitch categories,exact subset charges,known-video/replacement discovery,
quota/cache/Pacific-reset behavior,pre-dispatch cancellation,429 versus cached
reset,deferred evidence,concurrency,unknown acknowledgements and stale writers.
PostgreSQL connection and quota fallbacks are trapped during native execution.

One synthetic24-record history pass used74 native batch/read calls,3255 rows
read and508 written,including per-attempt shared YouTube debits,with24 simulated
HTTP requests. These are local fixture measurements,not hosted latency/cost
claims. No live provider query,data export,deployment or source mutation was
used. Full native daemon assembly,full-data transfer,Auth/web/other writers,
reviews and hosted correctness/performance/cost/cutover gates remain pending.

The actual classifier demand entrypoint also accepts the explicit native live
queue. Its regression first caught a PostgreSQL connection before the permanent
branch; the corrected path queues both approved platform slots without provider
I/O or PostgreSQL. Native demand with permanent-live mode off fails before
opening PostgreSQL. Legacy/default callers retain their original behavior.

### Classifier identity discovery and prompt catalog

The classifier's per-external transaction now uses discoverExternalCollaborator.
The existing PostgreSQL implementation and an explicit native D1 store share
that boundary. Native discovery routes secondary-platform accounts first, then
the existing global primary handle/channel/raw-name lanes. One bounded atomic
batch writes the identity and pending regex chip. It preserves curated fields,
existing reviews, independent collision rollback and the source CHECK-before-
primary-upsert order. Unknown acknowledgements are not retried.

Five derived identity-key lanes enforce the original Unicode uniqueness for
every database writer and import. Insert/update/delete triggers maintain them
using the same generated PostgreSQL scalar-lower profile as collaborator
matching. The mapping is immutable after schema construction. The migration 0100
blocked-account predicate is also database-enforced for both account slots,
including browser separator recovery, ASCII percent decoding, authority checks,
query/fragment handling and the original 8 KiB bound. Ordinary printable ASCII
URLs without either denied key or percent escapes avoid character expansion.
The source definition is fingerprinted. Hosted source text-profile attestation
remains an activation prerequisite.

loadRoster has a store-scoped, coalesced five-minute cache. Its native query
withholds oversized results and caps active channels at 512, their platform links
at 2048, approved externals at 8192 and the full response at 1 MiB. Active-channel
selection deliberately does not add an approval filter. External prompt names
use the source C-collation UTF-8 ordering and pinned lower mapping. SQL NULL array
elements remain NULL in storage; the prompt DTO preserves the deployed
postgres.js driver's string "NULL" representation. Host handles have a
separate 2048-row/64 KiB projection and remove exactly one leading @.

Repeatable offline verification:

    node --test scripts/d1-migration/classifier-identity-runtime.test.mjs

The oracle preserves the original source helper in
fixtures/classifier-external-source.ts, uses real PostgreSQL constraints and
the actual postgres.js array decoder, and compares against real local workerd
D1. Tests cover every scalar uppercase mapping, cross-slot/case identity,
concurrency, conflicts, account poisoning, source upsert ordering, stale/unknown
acknowledgements, rollback, cache behavior, result bounds and indexed usage.
Representative discovery with 300 unrelated identities takes one batch,
746 response bytes, 45 rows read and 25 written. A small prompt plus host-handle
read uses two calls, 1058 response bytes, 37 rows read and no writes. These are
synthetic local receipts, not hosted performance or cost measurements.

The native factories remain inactive. The full classifier tick, reverse mentions,
event maintenance and daemon startup still require composition before the worker
can switch databases. The remaining full-data, web/writer/Auth, review, hosted
performance/cost and recoverable cutover gates remain incomplete.

### Event maintenance and exact known-external mentions

The actual sweepCollabOverlapEvents, attachReverseNamedOrphans,
recomputeEventTiming and linkKnownExternalMentions entrypoints now accept an
explicit native maintenance store. Default PostgreSQL callers are unchanged.
The D1 constructor is inert and requires the pinned source text profile.

The event sweep reads at most 1024 ungrouped live/scheduled streams in a
1 MiB graph, plans the original greedy pair policy locally, then commits pairs,
forward attachments and reverse attachments in separate atomic phases. The pair
commit rejects a changed graph generation/revision. Each phase admits at most
1024 actions, a 1 MiB command and five seconds, with a final SQL clock fence.
Candidate phases materialize their complete bounded set before ordered writes;
reverse writes recheck another broadcast from the same host after each prior
action. An uncertain acknowledgement stops without retry. Failed or expired
phases roll back their event parents and memberships together.

Source duplicate graph multiplicity, early return for fewer than two initial
orphans, explicit-pair scheduling policy, six-channel inferred-event limit,
trusted reverse namers and microsecond temporal overlap are preserved. The source
pair query has no ORDER BY guarantee; D1 pins greedy ties to UUID order. Both
original PostgreSQL helpers are saved unchanged as test oracles. Empty events
retain the source NULL timing behavior, while ended members use the same fallback
timestamps. Slug collisions are resolved within the atomic phase.

Exact known-external matching reuses the original extractor and its eight-per-
stream / 250-reference caps. A single 256 KiB command uses database-maintained
Unicode identity keys, case-sensitive channel IDs, both platform slots, literal
case-insensitive host handles and approved external identities. Existing reviewer
decisions are preserved. It creates no identities and makes no provider call.

Repeatable offline verification:

    node --test scripts/d1-migration/collaborator-maintenance-runtime.test.mjs

The actual helpers run against source PGlite and real local workerd D1. Twenty
results cover semantic parity, stale graphs, lost/malformed acknowledgements,
late rollback, duplicate host broadcasts, input/output bounds, concurrency and
extraction caps. A synthetic 40-stream sweep uses four RPCs, about 13.4 KiB of
receipts, 6347 read rows and 377 written rows. Existing three-minute grouping and
30-second mention schedules remain unchanged. These measurements do not establish
hosted performance or the aggregate production cost.

Full reverse-mention text scanning, classifier/daemon composition, remaining
web/writer/Auth paths, full transfer/restore, review and hosted verification still
remain before activation. No live binding, dataset, provider budget or deployment
changed in this checkpoint.

### Reverse-mention matching and reconciliation

The PostgreSQL and explicit native D1 paths now share planReverseMentionPairs:
the same token/alias boundaries, roster-footer title-only policy, rounded
six-hour anchor window, reciprocal intent and exact evaluated/intended pairs.
The public linkReverseMentions and loadHostTokens helpers accept the explicit
native store. PostgreSQL remains the deployed/default path.

D1 maintains opaque per-stream text revisions and a compact candidate revision
instead of transferring descriptions to compute a digest. Viewer updates, event
membership and unrelated channel edits do not invalidate it. Source eligibility
changes do. A text change followed by a reversal may conservatively invalidate
once; the original text allowance still bounds this extra work. These revisions
are maintained for all writers/imports and cascade with stream deletion.

Each native store owns its digest, text cache, five-minute token cache and
96 KiB/180-second allowance with a three-fill burst. The candidate projection
retains the original live-first/NULL-first/UUID selection,250 rows,per-row size
filter,cumulative new-text allowance and complete-coverage counter. Actual JSON
row bytes are debited. Partial hydration returns before matching or deletion;
row/size exclusions prevent deletion while allowing complete positive evidence.
The response has a separate256 KiB bound. Token reads cap512 active approved
channels,2048 platform links and1 MiB.

A changed pass uses at most five RPCs including exact known-external matching;
a quiet pass uses one compact probe. The shared planner's ordered actions,
candidate fence and compact250-by250 intent matrices enter one atomic mutation.
Current reviewer provenance,approved survivors,open/small event membership and
both same-host broadcast guards are checked inside the transaction. The command
caps250 streams,62500 directed actions,1 MiB and a five-second final SQL fence.
Stale input,failed/late commits and unknown acknowledgements stop without retry.
An expired phase rolls back new chips,attachments,timing and deletions together.

Repeatable offline verification:

    node --test scripts/d1-migration/reverse-mentions-runtime.test.mjs

The original helper is preserved unchanged in fixtures/reverse-mentions-source.ts.
Twenty-five results compare real PostgreSQL with actual helper calls through
local workerd D1: CJK/ASCII tokens,footer rules,visibility and host eligibility,
positive/negative epoch rounding,reviewed duplicates,event guards,provenance,
ended/unseen pairs,partial/oversized/250-row coverage,text burst/refill,cache
expiry,unrelated updates,races,concurrency and failed/unknown commits.
A dense20-stream fixture creates380 links with four RPCs,14691 response bytes,
31658 read rows and3805 written rows. These are local synthetic receipts,not
production throughput or cost proof.

Native classifier tick and independent maintenance-lane composition are next.
Daemon startup,remaining application writers/web/Auth,full transfer/restore,
full-scope review,hosted performance/cost and recoverable cutover remain pending.
No live provider query,data export,deployment or source change occurred here.

The full-schema regression also exposed a scheduled-repair receipt assumption:
D1 total changes includes revision-trigger writes. Scheduled repair now checks
SELECT changes() immediately after each UPDATE within its existing atomic batch,
against exact RETURNING cardinality and its original200/50 limits. Trigger usage
remains measured separately; truncated receipts still fail without retry. This
adds scalar receipts inside the same RPC,not another network call. The updated
real source/worker/D1 repair suite has15 passing results.

## Native classifier and maintenance composition

The explicit, inactive createD1ClassifierRuntime factory now combines the input,
identity, classification, mention/event and permanent external-live stores.
classifyStreamsTick accepts this storage instance for the complete shared flow,
including both URL- and LLM-origin external demand. Native demand settles before
normal, canceled or exceptional tick exits; a lost acknowledgement is never
retried. Existing provider admission and eight-per-stream demand slots remain.

Independent mention and maintenance calls use the same store while a model
request is pending. The existing three-minute sweep throttle belongs to that
native instance, shared by standalone and independent calls. Permanent external
refresh stays in the existing independent drain. Native classification rejects
legacy external mode before any query. Disabled/missing-key/canceled entrypoints
perform no I/O. The default daemon and its dispatch schedules are unchanged.

Repeatable offline integration:

    node --test scripts/d1-migration/classifier-runtime.test.mjs

Sixteen results exercise actual classifier/maintenance entrypoints, real local
workerd D1 and synthetic HTTP through the real parser/Twitch adapter. Tests trap
every PostgreSQL factory call, check persisted classifications, safety guards,
HTTP reservations, external demand and live outcomes, and cover slow-model
independence, shutdown, native-mode rejection, ambiguity/no-retry, eight-slot
deduplication, fallback attribution and runtime-scoped maintenance cadence.
One complete single-stream fixture uses 11 calls, 3672 response bytes, 183 read
rows and 11 written rows. These are synthetic local receipts, not hosted cost
or performance acceptance.

Next is common daemon bootstrap and remaining application/web/writer/Auth
integration, followed by full transfer/restore, full-scope Pro review and hosted
correctness/performance/cost acceptance. No production activation or full data
copy is implied by this local checkpoint.

## Complete native polling-loop ownership

createD1PollRuntime now assembles all database lanes owned by the actual runPoll
entrypoint: full snapshots and WebSub inbox, status frames, classifier and
independent mention/event maintenance, scheduled repair, and shared provider
admission/accounting. Construction is inert. Passing the complete runtime to
runPoll installs native quota admission before any provider producer; incomplete
configuration and incompatible legacy external mode fail before SQL.

The same existing dispatch policies run with loop-owned native state: classifier
single-flight/backoff and commit wake, two full-poll slots,30-second mentions,
three-minute event maintenance,15-minute scheduled repair, quota pacing and
five-minute stats-only cache pushes. Background dispatch now returns its promise
so the loop can join it. Shutdown and exceptional exits abort the owned status
loop, join existing background calls and drain native demand/accounting without
replaying uncertain operations. Each operation retains its own bounded timeout;
joining is not proof that a provider has resolved an ambiguous receipt.

Repeatable local integration:

    node --test scripts/d1-migration/poll-loop-runtime.test.mjs

Thirteen results exercise actual runPoll and every native lane with workerd D1,
the real singleton YouTube adapter/status/LLM parser and synthetic HTTP. They
verify ingestion through classification, native admission before provider calls,
WebSub settlement, cadence/backoff, slow-model and slow-full-snapshot independence,
shutdown of pending work, exceptional exit, no-retry failures, coalesced cache
pushes and preserved PostgreSQL default selection.
A complete fixture loop uses25 calls,10758 response bytes,552 read rows,66 written
rows and4 simulated provider requests. These are local synthetic metrics.

The serve/CLI root still selects PostgreSQL. Its other producers (chat, durable
daily jobs, notifications/reviewer batches and remaining catalog operations) must
also have native storage before full daemon activation. Reuse this runtime's
quota instance for other producers; do not create parallel schedulers or switch
part of the deployed daemon. Full dataset transfer/restore, web/Auth integration,
Pro review and hosted correctness/performance/cost acceptance remain required.

## Native durable daily scheduling

The actual tickDailyJob caller accepts an explicit createD1DailyJobStore.
Construction is inert; the default serve/CLI still uses PostgreSQL. This is a
storage dependency for the existing scheduler, with no new timer or service.
The full transfer must retain worker_job_run before activating native startup,
so an already completed slot is not repeated when changing providers.

Each claim is one conditional UPSERT on the existing job-name primary key.
Each completion is one conditional UPDATE matching the slot, exact claim
timestamp and running status. Six-digit imported timestamp precision is retained.
The existing 90-minute stale-running recovery and rounded retry interval remain;
completed/failed jobs wait for their next daily slot, and canceled runs remain
reclaimable. Unknown claim receipts never launch the job. Completion transport
errors log the unknown outcome without submitting a contradictory second write;
this single-outcome handling also applies to the default PostgreSQL caller.
Only the existing optional Sentry monitor runs.

Repeatable local integration:

    node --test scripts/d1-migration/daily-schedule-runtime.test.mjs

The 17 results use real local workerd D1, the actual caller and a SHA-pinned
copy of the original scheduler against PGlite. They cover simultaneous daemons,
prior completed/failed imports, strict stale boundaries, microsecond ownership,
next-slot execution, cancellation, lost/malformed receipts, default selection,
and the four existing UTC schedules. A synthetic day retains 4 x 96 claim
statements plus 4 normal completions: 388 calls, 776 read rows and 8 written rows.
The local response payload is approximately 68 KiB for that fixture; HTTP
transport/setup overhead and real workload costs are not established by it.
Database calls retain a five-second local deadline and no automatic replay.

The daily music/channel-playlist/category-art job bodies and remaining serve
producers still require native composition. No hosted provider calls, deployment
or database switch accompanied this checkpoint. Full transfer/restore, Auth/web
integration, Pro reviews and hosted correctness/performance/cost gates remain.


## Native daily category-art and channel-playlist jobs

The actual refresh-category-art and refresh-channel-playlists callers accept
explicit native stores. Their default callers still use PostgreSQL. Construction
is inert, and this checkpoint adds no scheduler, hosted binding or activation.

Category-art selection groups identical trimmed labels in SQL before applying the
pinned PostgreSQL scalar lowercase profile. It preserves visible-stream counts,
modal labels, the strict 30-day miss boundary, artless retries, Twitch exact batches
of 100, and 100ms search spacing. PostgreSQL leaves equal-total category order
unspecified; native SQL uses a deterministic key tie. Native reads have a 128 KiB
response gate, commands a 512 KiB limit and operations a five-second deadline.
The default 400-name fixture uses two database calls, 42,392 response bytes,
6,417 read rows, 800 written rows including indexes, and four exact plus 400
synthetic search requests. This does not measure the hosted full-roster cost.

Channel playlists reuse the shared native quota snapshot and actual YouTube
adapter. Existing sequential processing, five-minute channel ownership, 20-page
listing limit and 200-item snapshot prefix remain. Targets are selected in SQL;
the source target order is unspecified, while native SQL orders by link ID.
Native responses have a 128 KiB gate and commands a 1 MiB limit. Authoritative
item reconciliation uses one atomic five-statement batch: transient deadline
guard, parent lookup, obsolete-position deletion, changed-item UPSERT and final
guard removal. Positions remain identities, so duplicate videos at distinct
positions are valid. Unchanged child rows are not rewritten. Constraint or final
deadline failure rolls back the batch; a lost acknowledgement is never replayed.
Cancellation can leave an in-flight outcome unknown, but stops later continuation.
Wall time is also checked after HTTP, before later reads or writes, so a delayed
timer callback cannot allow work beyond the original channel deadline.

Repeatable local integration:

    node --test scripts/d1-migration/category-art-runtime.test.mjs scripts/d1-migration/channel-playlists-runtime.test.mjs

The 33 results use SHA-pinned original callers against PGlite, real local workerd
D1, actual platform adapters and synthetic HTTP. They cover source selection and
DTO parity, Unicode folding, cached-art eligibility, partial rate limits, playlist
unhide/retirement, incomplete provider responses, atomic reconciliation, quota
admission, cancellation, final deadlines, ambiguity and input/result bounds.
A complete 200-item playlist fixture uses 13 calls, 9,439 response bytes, 1,273
read rows, 647 written rows and six synthetic YouTube requests. The fixture clock
adds some local reads; neither fixture includes real HTTP/setup overhead or
establishes hosted billing and performance acceptance.

Music sync, remaining daemon producers and common bootstrap still require native
storage. Web/Auth and all writers, full transfer/restore, source text-profile
attestation, full-scope Pro reviews, hosted correctness/performance/cost and a
recoverable cutover remain incomplete.


## Native curated music playlist sync

The actual sync-music-playlist caller now accepts an explicit native store and
the same shared YouTube quota runtime as the other native jobs. Its default
entrypoint remains PostgreSQL. The curated playlist ID, normal-only quota gate,
200-video prefix, five provider-request ceiling and dry-run behavior are retained.
Candidate streams must still be ended, visible, YouTube uploads on active approved
channels with no existing performance. Song normalization, inferred type, primary
uploader, curated vocalist matching, nullable dates and duration flooring use the
existing caller's pure helpers.

Candidates, active roster and matching songs are filtered/projected in SQL with
128 KiB result gates. Existing-song matching uses the pinned PostgreSQL scalar
lowercase profile in SQL, then the original JS locale-lowercase map in the caller
path. Those operations differ for some Unicode strings; the source behavior is
preserved. Native ID ordering only resolves source-unspecified candidate or
duplicate-song ordering. No unique title constraint is added.

Discovery plus commit has a five-second deadline. One atomic five-statement batch
uses the existing transient playlist guard, inserts missing songs, inserts
performances with conflict-skip behavior, adds vocalist links only for the new
performance UUIDs, then checks/removes the guard. A constraint or final-deadline
failure rolls back every write. Existing performances and their attribution are
not overwritten. The source permits unlocked concurrent song creation; native
storage retains that possibility while the existing performance key prevents
duplicate videos. An unknown acknowledgement is never replayed.

The one MiB command bound counts bound JSON for every statement, including the
performance plan repeated in the link statement. The private remote protocol
also independently bounds the complete encoded request. Invalid input, missing
text profile, cancellation or an oversized lookup stops before catalog writes.
The active roster and matching-song projections each reject more than 1000 rows.

Repeatable local integration:

    node --test scripts/d1-migration/music-playlist-runtime.test.mjs

Twenty results use the actual caller, a SHA-pinned original PostgreSQL caller
on PGlite, real local workerd D1 and the real singleton YouTube parser/admission
with synthetic HTTP. They cover eligibility/DTO/Unicode parity, dry-run, repeats,
a conflict introduced between selection and commit, FK/final-deadline rollback,
concurrent calls, lost/malformed receipts, cancellation, command/read bounds,
missing profile, throttle/admission failures and the 200-video prefix. That full
fixture uses 10 calls, 90,010 response bytes, 3,623 read rows, 3,037 written rows
and five simulated provider requests. This includes local fixture-clock overhead,
excludes real transport/setup, and is not hosted cost/performance acceptance.

All four existing daily job bodies now have locally verified native paths.
Remaining chat, notification and reviewer/correction consumers still precede full
server/CLI startup composition. Full web/Auth/all-writer coverage, data transfer
and restore, source text-profile attestation, full-scope Pro review and hosted
correctness/performance/cost acceptance remain incomplete.


## Native chat persistence and actual ingestion

The actual ingestStream, shared persistEvents and RosterCache accept an explicit
native ChatStore. Native ingestion requires its roster cache to use that same
store; an incomplete or mixed dependency fails before any database or HTTP call.
Default startup remains PostgreSQL; explicit native runtime callers are described
below. Nothing is activated by importing the native factory.

A single native batch inserts the retained event prefix, updates session counters
using the preceding INSERT's direct changes(), then asserts its five-second
commit deadline. Any late constraint or deadline error rolls back the batch.
The last assertion is read-only: no transient guard rows are written on each
8-second flush. Null last-event timestamps preserve prior values. Session starts
reset counters while retaining historical events and the previous event timestamp.
Standalone sweep persistence changes no session aggregate. Existing no-op
suppression and 100-event flush boundaries remain in the actual caller.

The transport makes no automatic retry. A refusal raised before dispatch keeps
the existing flusher behaviour: the unconfirmed prefix is retained and a final
failed flush leaves the state in error rather than declaring completion. Any
failure after a batch is dispatched is an unknown outcome
(`ChatStorageOutcomeUnknownError`): the session sends no further flush SQL and
builds no further Masterchat client (including when the provider-error cleanup
flush is the first unknown outcome), and the stream is quarantined. Every
unknown outcome is its own quarantine: the store holds it in memory at once
under a new quarantine ID, and one idempotent batch inserts that quarantine's
own `app_chat_quarantine` row (keyed by quarantine ID; native-only,
`chat-schema.mjs`) and finishes the state in error. Overlapping sessions in
separate processes can leave several open quarantines on one stream; none
replaces or absorbs another. Continuous, promoted, dormant and automatic
archived selections exclude a stream with any open quarantine and activation
refuses it, including after a restart, until an operator has released each one
by its ID with `tsukimi-worker chat-quarantine --stream-id <uuid> --release
--quarantine-id <uuid>` (`docs/runbook-d1-chat-quarantine.md`). A release
deletes only the named quarantine and reports how many remain open, so neither
retrying an unknown release outcome nor releasing one quarantine can clear
another. A failed record stays held and is retried at each continuous
selection, one request per quarantine at a time and always with the same ID;
the release leaves `app_chat_quarantine_release`, which refuses a late attempt
of a released ID. Final writes have independent finite deadlines so parent
cancellation can still drain them.

After releasing a quarantine, replay the selected archive with
`tsukimi-worker backfill-chat --stream-id=<uuid>`. The explicit stream ID also selects
archives older than the automatic backfill window.

Each native event command is limited to 1000 events and one MiB of serialized
bound values. Unsafe integers and invalid UTF-8/Unicode inputs fail before SQL.
Roster reads retain approved active YouTube eligibility, five-minute coalescing
and failure cooldown, with a SQL-side 128-KiB projection gate and 1000-row cap.
A failed refresh preserves the previous cache. Public chat readers, Auth and
provider polling cadence are unchanged.

Repeatable offline integration:

    node --test scripts/d1-migration/chat-storage-runtime.test.mjs

The suite uses SHA-pinned original ingestion/persistence/roster source on
PostgreSQL PGlite, real local workerd D1, and the installed Masterchat parser and
iterator with synthetic HTTP. It checks atomic/dedup/partial-repeat parity,
lost-receipt retry, concurrent insertion, late failure rollback, lifecycle and
restart behavior, actual filters and >100-event batching, provider errors,
shutdown, cache recovery, payload bounds and accidental PostgreSQL fallback.
The 107-event actual-ingest fixture uses four D1 calls, 6,790 response bytes,
437 read rows and 755 written rows including indexes and local clock checks.
These are local operation metrics, not hosted cost or latency acceptance.

Quota impact:
- Meters: local CPU/disk only at this checkpoint; no hosted queries or deploys.
- Expected delta: zero current hosted usage. Later activation replaces existing
  database operations and preserves the 8-second/100-event flush policy.
- Guard/measurement: unchanged-snapshot suppression, one-call atomic flush,
  read-only deadline assertion, finite row/byte limits and local receipt metrics.
  Production traffic and total migration cost still require hosted acceptance.

## Native continuous chat and dormant-room orchestration

ChatIngestPool, createFreechatSweep and runChatReconcileLoop now accept the
same explicit native ChatStore as ingestion and the roster cache. The existing
server/CLI root still chooses PostgreSQL. The subsequent archived-chat checkpoint
adds native backfill composition; neither checkpoint activates hosted chat or
completes the full database migration.

Native continuous candidates retain live-first ordering, active/approved visible
non-member YouTube filters, the strict scheduled lead/lag window, six-hour probe
cooldown and promoted-room bypass. Imported timestamps are compared as canonical
six-digit UTC text before conversion to application Date values. SQL projects
only four identity/timing fields and fails on more than1000 candidates or128KiB.
It does not limit candidates to40 because active/cooldown entries may precede
eligible new subscriptions. Overflow fails before reconciling task ownership.
Dormant selection keeps the complementary window, skipped-room retry, NULL-last
schedule ordering and60-room cap. Stable IDs only resolve source-unspecified ties.

An unsubscribed task now remains owned until its final write settles. It stays
in activeIds for sweep exclusion, cannot be resubscribed concurrently, counts
toward the40-owned-task ceiling and is joined at shutdown. size() continues to
report active subscriptions. A stopped/aborted pool cannot start a task after a
pending candidate query returns. Three regressions reproduced these lifecycle
failures before their repair; default PostgreSQL callers receive the same fix.

The actual runner retains30-second reconcile,30-minute sweep,one-hour promotion,
120-second resubscribe cooldown,24-hour terminal dead-list and30/60/120/240/300s
initial-roster recovery. Healing is compare-and-set on an active state. A lost
heal receipt is not automatically retried; the sweep preserves the original
single-probe behavior after logging the failure. An explicitly native pool or
sweep requires the same-store roster cache. Existing Masterchat iterator HTTP
and retry behavior are retained; stop() is not assumed to cancel its iterator's
pending HTTP call, and the shutdown fixture explicitly returns that response.

Repeatable local integration:

    node --test scripts/d1-migration/chat-runtime.test.mjs
    pnpm --filter worker exec vitest run src/lib/chat/pool.test.ts

Twenty-three integration results exercise the actual native runner/pool/sweep,
installed Masterchat parser/iterator, original PostgreSQL selectors and sweep,
real local workerd D1, lifecycle ownership, precise window boundaries, cooldowns,
recovery, receipts, bounded projections and the chat quarantine (no
resubscription, reset or flush after an unknown flush outcome, restart survival,
in-memory hold and retry, operator release by quarantine ID, a retried release
that refuses a newer quarantine, one in-flight record per stream, and the
release marker refusing a late attempt). The three-tick runner fixture uses
12 native calls,4,916 response bytes,64 read rows,19 written rows and3 synthetic
chat HTTP requests, with no PostgreSQL fallback or hidden runtime error. Fake
clock advancement waits for actual sessions to finish so it cannot silently
turn a healthy session into a deadline failure. These are local operation
metrics, not hosted performance/cost acceptance.

Quota impact:
- Meters: local CPU/disk now; no hosted provider/database/deploy/timer changes.
- Expected delta: no current hosted usage. Later native selection replaces the
  existing queries at2880 reconciles,288 roster refreshes and48 sweeps/day.
  The60-room sweep ceiling is2880 probes/day before exclusions/dead-list.
- Guard/measurement: unchanged cadence/backoff/cache; SQL projections and limits;
  owned-task cap, original100-event/no-op-suppressed8-second flush and local
  receipt metrics. Full traffic/performance/cost acceptance remains pending.


## Native archived-chat CLI

`runBackfillChat` accepts an explicit `ChatStore`, shared by target selection,
roster lookup and actual replay ingestion. Root startup still selects PostgreSQL.
The original CLI is preserved as a SHA-pinned PostgreSQL oracle in
`fixtures/chat-backfill-source.ts`.

Native selection retains the default 90-day window, ended/archived/visible
non-member YouTube and approved/active channel filters, completed-state exclusion,
`--redo`, descending start-time ordering and `--limit`. A stable ID resolves
otherwise unspecified timestamp ties. Explicit `--stream-id` retains its filter
bypass and accepts conventional uppercase UUIDs. Six-digit canonical timestamps
are compared before conversion to application Date values.

The complete projected target list is selected in one statement before replay.
SQL rejects a result exceeding 1 MiB JSON or 10,000 targets, before any replay
HTTP, instead of silently truncating. Existing `--limit` supports smaller manual
runs; completed streams are excluded on subsequent runs unless redo is requested.
A large requested limit is allowed when the actual result fits. These bounds need
hosted suitability verification before activation. Selection never transfers
stream descriptions or historical chat bodies.

Replay remains sequential, including final writes before the next stream. The
installed Masterchat replay parser, filtering, renderer-ID deduplication,
per-session aggregates and existing error handling remain in use. Pre-aborted
native callers are inert; cancellation during selection starts no replay and
cancellation during final persistence still drains accepted events. Native
selection failures do not fall back to PostgreSQL or retry automatically. This
CLI remains unscheduled.

Repeatable offline E2E:

    node --test scripts/d1-migration/backfill-chat-runtime.test.mjs

Twelve passing results compare the original CLI/SQL on PGlite with actual native
selection and CLI ingestion on workerd D1. They exercise cutoff microseconds,
filters, flags, explicit overrides, snapshots under concurrent target insertion,
serial execution, duplicates, aborts, failure continuation and SQL-side byte/row
bounds. Provider HTTP is replaced at the transport boundary; no live replay is
run. The two-stream fixture records 8 D1 calls, 3,621 response bytes, 49 read
rows, 36 written rows and 2 synthetic replay HTTP requests, with no PG fallback.

Quota impact:
- Meters: local CPU/disk for this validation; future manual D1 reads/writes,
  private Worker requests and Render/YouTube bandwidth.
- Expected delta: zero current hosted usage or new recurring work. One native
  projected selection replaces one PostgreSQL query per manual invocation;
  roster refresh and serial replay/persistence cadence remain unchanged.
- Guard/measurement: complete target selection bounded at 1 MiB/10,000 rows,
  existing operator limit, cancellation gates and measured local receipts.
  Real replay volume and provider headroom require admission before execution.
  Full-data transfer, hosted performance/cost, Auth and recoverable cutover
  acceptance remain incomplete.


## Native notification delivery and operator CLI

`drainNotifications`, `selectPendingNotifications` and `runDrainNotifications`
accept an explicit `NotificationStore`. The same real payload renderer and
outcome logic serve both PostgreSQL and D1. The daemon/CLI root still selects
PostgreSQL; this checkpoint does not activate delivery on a hosted D1 database.
Original notification and CLI source snapshots are SHA-pinned under `fixtures/`.

PostgreSQL holds `FOR UPDATE SKIP LOCKED` through HTTP and settlement. Native D1
uses `app_notification_claim`: a 30-second database-time claim per pending row,
with a random owner and authoritative current attempts. Another drain skips an
owned row. No claim heartbeat or lease-renewal query is added. Before HTTP, the
larger elapsed wall/monotonic interval must leave more than the five-second HTTP
and five-second settlement allowances. This also rejects an old claim after
host suspension. A confirmed claim with no outcome (such as missing webhook)
is released without incrementing attempts.

Outcome update, owner removal and a final database-time ownership assertion run
in one D1 batch. Expiry, late failure or changed ownership rolls back all effects;
a stale owner cannot clear a replacement claim. Unknown claim receipts start no
HTTP. Unknown settlement receipts never become an alternate failed-attempt write
or an immediate retry; uncertain ownership remains until expiry. The inherent
external POST/settlement crash window still permits eventual redelivery, as with
the source. This is not an exactly-once delivery claim.

Selection preserves oldest-first order and the requested limit (ID resolves
unspecified ties). It projects the existing payload fields and rejects more than
128 KiB JSON or 1,000 returned candidates before delivery. A large requested
limit is accepted when actual results fit. Default selection remains 20. Native
pre-abort is inert; cancellation before HTTP stops delivery, while cancellation
during an accepted HTTP request still joins settlement before later rows stop.

The existing 500ms pacing, five-second HTTP timeout, five-attempt cap, 30-minute
staleness gate, hidden outcome, per-webhook Retry-After cooldown, seven-day strict
retention cutoff and once-hourly pruning remain. Prune retains the source's
indexed settled-age delete with metadata-only response; claim rows cascade.
Dry-run CLI renders source-identical payloads without writes or HTTP.

Repeatable offline E2E:

    node --test scripts/d1-migration/notification-runtime.test.mjs

Eighteen results exercise actual drain/CLI code on workerd D1 against the
original PostgreSQL implementation on PGlite, with synthetic Discord HTTP.
They cover payload/state parity, failures/cooldowns, concurrent drains, expiry,
unknown receipts, atomic rollback, cancellation, suspended-host clocks,
retention and dry-run behavior. The actual two-notification drain uses 6 D1
calls, 3,204 response bytes, 47 read rows, 8 written rows and 2 synthetic HTTP
requests, with no PostgreSQL fallback.

Quota impact:
- Meters: local CPU/disk now; future D1 reads/writes, private Worker requests,
  Render bandwidth and Discord HTTP.
- Expected delta: zero hosted usage now. Existing 30-second cadence means at
  most 2,880 selection calls/day; hourly prune cadence and restart behavior
  stay unchanged. Each attempted native delivery adds a short claim and its
  removal around the existing outcome write; there is no lease renewal loop.
- Guard/measurement: 20 default candidates, SQL 128 KiB/1,000-row response gate,
  30-second ownership, five-second SQL/HTTP bounds, existing retry/pacing gates
  and local receipts. Current volume/headroom and initial prune catch-up must
  be admitted from the full copied dataset before activation. No real messages,
  hosted queries, deploys, services or timers were used. Full web/Auth/writers,
  transfer/restore, Pro review, hosted performance/cost and cutover remain open.

## Native Cursor live batching and worker dispatch

The actual `drainCursorReviews` accepts an explicit native store from
`createD1CursorReviewDrain`. The existing daemon root still selects PostgreSQL.
Native capture and dispatch also require `app_cursor_control.capture_enabled=1`;
schema creation defaults it to zero, so copying an active source config cannot
create or deliver review work during restore.

The captured migration 0074 definitions for all six Cursor functions match the
saved catalog fingerprints when installed on local PostgreSQL. Native capture
preserves visible-live transitions, remembered membership, immutable anchors,
the ten-minute event window, 64-member overflow, 90-second collection and
coverage snapshots. Member probes use indexed event membership and stream IDs;
unrelated stream history does not add reads in the local regression.

Native dispatch retains the source four-candidate selection, daily UTC cap of
24, maximum two runs per group, 30-minute ownership, four expirations per tick,
and 32-row seven-day retention. The follow-up-limit check precedes the daily
budget exit, including its effect on later candidates. One atomic D1 call
commits batches, counters and durable delivery intents together. An empty active
tick writes no rows. SQLite's delivery sequence is initialized during schema
setup to avoid an otherwise unnecessary write on the first idle dispatch.

Each durable delivery captures the configured private URL/key and exact
`tsukimi-cursor-batch/v1` payload. A committed one-attempt claim precedes HTTP;
no automatic retry follows an unknown attempt receipt, timeout, network failure
or HTTP error. A lost enqueue receipt leaves queued intent that a later ordinary
tick can claim, without creating or charging another batch. Negative request
IDs identify native delivery records separately from legacy positive pg_net
IDs. Neither delivery acknowledgement nor the `sent` counter proves a completed
review: `sent` still counts newly queued requests.

The real worker sends at most four requests per tick, with five-second HTTP
timeouts, redirects rejected and response bodies cancelled. It joins outcome
settlement after an admitted request is aborted during shutdown. Elapsed wall
and monotonic time both fence dispatch after host suspension. The existing
30-second cadence and five-minute failure backoff remain; native backoff is
scoped to its store, with no PostgreSQL fallback or extra retry timer. Each D1
operation is bounded at five seconds. URL/key/payload sizes are capped at
4/8/4 KiB; overflow rolls back the dispatch instead of truncating data.

Claim, ownership snapshot and completion primitives preserve single ownership,
lease expiry and the batch's captured live subset. **The ownership read alone
does not authorize writes.** Atomic old/new-target writes and source column
grants are implemented by the restricted helper below. Native reviewer
transport, correction consumers and full daemon/CLI startup remain required.
This checkpoint must not be activated as a complete reviewer migration.

Repeatable offline E2E:

    node --test scripts/d1-migration/cursor-review-core.test.mjs

Thirty results use original PostgreSQL functions on PGlite, real workerd D1 and
the actual worker with synthetic HTTP. They cover source parity, concurrency,
expiry, budget/retention bounds, rollback, lost receipts, shutdown, suspended
clocks, zero fallback, copied credentials and bounded row reads. Source fixtures
and validation logs are hashed in the migration evidence.

Quota impact:
- Meters: local CPU/disk now; future D1 rows, private Worker requests, Render
  bandwidth and Cursor webhook/review usage.
- Expected delta: zero hosted queries, provider calls, real messages, deploys,
  services or monitors for this work. Existing cadence is at most 2,880
  invocations/day. The empty native tick measured one call, 569 response bytes,
  11 read rows and zero writes: about 1.64 MB of response JSON and 31,680 reads
  per day at that cadence, excluding transport headers/request envelopes.
  At most 24 deliveries/day add one claim and one settlement call each; no
  ownership-renewal loop is added. Capture frequency remains source-driven.
- Guard/measurement: source caps, fixed-size intents, admission before HTTP,
  no uncertain delivery replay and real local receipts. Four actual simulated
  sends measured nine D1 calls, 3,852 response bytes, 335 reads and 63 writes.
  Capture measured 52 reads and 16 writes both with zero and 150 unrelated
  streams. These are representative fixtures, not a production bill or full
  dataset performance proof. Full data transfer, role/Auth verification,
  all web/writer paths, Pro reviews, hosted latency/cost and recoverable cutover
  remain incomplete.

## Native restricted Cursor mutations and event creation

`createD1CursorWriter` is an internal backend helper. `mutate` accepts structured
single-row commands with the six source tables' exact operation/column grants,
unique selectors and optional old-value predicates. It accepts 1–48 mutations,
up to 1 MiB of input, in one atomic call with at most 99 statements and a
64 KiB receipt. Ownership and lease are checked inside the transaction; old and
new stream targets must belong to the batch. Collaborator inserts retain the
forced `manual:grok-review` provenance. An event inserted directly must have a
member before commit, and every requested mutation must affect exactly one row.

The separate `createEvent` operation retains migration 0063's original 1–64
members and 64 KiB source `jsonb::text` input limit. It checks membership
snapshots in UUID order, preserves stale/out_of_scope/conflict outcomes and
commits the parent plus every attachment atomically. Timestamp comparisons keep
six fractional digits and explicit offsets, including PostgreSQL rounding.
A concurrent D1 command serializes into a stale/conflict outcome instead of the
source advisory-lock `busy` response; it cannot commit stale assignments.
The command uses three statements in one call, a normalized 96 KiB input bound
and a 4 KiB receipt. Late ownership/deadline failures roll everything back.

Both operations have a five-second database deadline, copy input before awaiting
I/O, and never retry an unknown commit. Existing trusted trigger effects retain
their source SECURITY DEFINER semantics; permission checks cover direct reviewer
mutations rather than restricting derived updates to other linked hosts.

This is not a public authentication endpoint. The reviewer must not receive a
raw D1 binding or the backend SQL transport key. Restricted transport, actual
correction consumers, daemon bootstrap and hosted verification remain pending.
Saved table ACLs and pinned migration 0074 column grants support the local
oracle; final source-column-ACL attestation is still required before cutover.

Repeatable offline E2E:

    node --test scripts/d1-migration/cursor-writer.test.mjs

The suite installs original source functions and restricted grants on PGlite,
checks their catalog fingerprints, and compares real workerd D1 writes. It covers
permissions, old/new scope, full rollback, concurrent decisions, lost receipts,
input immutability, expiry, event ordering/precision and bounded usage. The
schema builder rejects changed event-function fingerprints and still refuses
incomplete migration output for deployment.

Quota impact:
- Meters: local CPU/disk now; future D1 read/write rows, private Worker requests
  and Render transport bandwidth.
- Expected delta: zero hosted queries, provider calls, messages, deployments or
  schedules during this implementation. Each admitted correction transaction
  uses one call. A classification correction measured 981 response bytes,
  22 reads and 6 writes with 150 unrelated streams; a 64-member event measured
  644 response bytes, 2,632 reads and 270 writes. No renewal or retry loop.
- Guard/measurement: per-call byte/statement/member limits, atomic ownership,
  original editorial permissions, final deadlines and local D1 receipts. These
  are fixture costs, not a full-data performance or monthly cost claim. Actual
  correction frequency and full-data headroom remain part of hosted acceptance.

## Native persisted correction admission

The actual worker `createCorrectionAdmission` accepts an explicit native store
from `createD1CorrectionAdmissionStore`. It keeps the original denial-only cache,
smaller-write behavior and `review_find_collaborators` snapshot mapping. Default
endpoint/startup selection remains PostgreSQL while the remaining named-tool
operations and restricted transports are being ported.

The native operation matches the pinned migration 0077 function, including
`review_twitch_live`. It requires all four imported counters, never resets or
reconstructs them, and commits admission independently before editorial work.
UTC limits remain capabilities 8/hour and 64/day, snapshots 64/hour and 256/day,
corrections 32/hour and 256/day, and row units 32/hour and 768/day. Event creation
costs members plus one (2–17 units). Reads cannot spend correction credits.
Future counter clocks, day-before-hour checks and latest-retry/bucket tie order
retain source behavior. Denials do not partially charge counters.

One three-statement atomic D1 call returns at most 2 KiB and has a three-second
final database deadline. Concurrent callers cannot spend the same credit.
Unknown/malformed receipts never trigger replay or refund; an admitted failed
or stale editorial attempt still counts. No new counter table, initializer,
positive cache, lease, timer or provider request is introduced.

Repeatable source-oracle and actual-caller E2E:

    node --test scripts/d1-migration/correction-admission.test.mjs

Thirteen results exercise original PostgreSQL function/grants and the immutable
original caller alongside real local workerd D1, including source hash drift,
all tools/caps, resets, future clocks, missing imported rows, concurrency,
restart/cache behavior, malformed/lost receipts, cancellation and final rollback.

Staging's newer YouTube omission-health fix is integrated into the shared
native/PostgreSQL controller. The native frame test verifies definitive absent
IDs can settle for readiness, malformed evidence cannot, expired evidence still
ages despite wall-clock rollback, and neither case fabricates lifecycle writes
or completed reconciliation. Scheduling and provider admissions remain shared.

Quota impact:
- Meters: local CPU/disk now; future D1 read/write rows, private Worker requests
  and Render transport bandwidth under existing correction traffic.
- Expected delta: zero hosted queries, provider requests, messages, deployments
  or new schedules during this work. One native call replaces each existing
  uncached admission. The same 576 admitted-tool/day ceiling remains; denied
  calls retain the existing transport/cache behavior and are not counted as
  successful admissions. No claim is made that all requests total only 576.
- Guard/measurement: imported counters, fixed source caps, denial-only cache,
  3-second deadline and 2 KiB receipt. One actual native admission measured
  604 response bytes, 32 read rows and 7 written rows locally. Full-data/provider
  headroom and complete endpoint/runtime verification remain required.

## Native named correction snapshots and edits

`createNativeReviewStore` composes the existing durable admission consumer with
native snapshots, collaborator edits, event membership attach/move/detach,
atomic event creation, verified Twitch publication and classification corrections.
The original PostgreSQL factory and deployed HTTP/CLI selection are unchanged.
The partial native capability result explicitly said `ready:false`; reverse
collaborator discovery remained unavailable. Readiness and writes are now
gated by `REVIEW_NATIVE_WRITES`; see "Reviewer write gate" below.
This is an implementation checkpoint, not a completed endpoint or migration.

Snapshots project only the existing compact fields. Descriptions and raw audit
JSON are never exported to derive a revision. Private per-stream version rows
use opaque 32-hex tokens; every writer maintains them through narrow triggers.
No-op updates and unrelated streams preserve the relevant token. Unlike the
source content MD5, changing a value and restoring it requires a fresh native
snapshot. Tokens must not be reused across backends or restored database copies.
This intentionally conservative concurrency rule avoids reviving old authority.

The two edit tools keep the source eligibility, approved identity, non-self,
external-removal, alias-duplicate, provenance and expected-state checks. Membership
comparison retains six fractional digits and accepts equivalent timestamp offsets.
Each write is one atomic three-statement batch with a final eligible-host/version
and three-second deadline check. The independently committed admission is retained
on stale outcomes, rollback, or unknown acknowledgements. No automatic replay. UUID lookup and writes accept the existing contract’s
uppercase forms using PostgreSQL’s canonical lowercase representation; the
non-self rule checks that canonical identity too.

Local source-oracle verification uses the pinned original caller and backend role
SQL with PGlite, plus the actual native consumer and local workerd/D1. Run:

    node --test scripts/d1-migration/correction-tools.test.mjs

Cases cover source outcome/state parity, revision isolation, concurrent aliases,
full-precision membership, input boundaries, final-fence rollback, lost/malformed
receipts, and explicit partial readiness without PostgreSQL/provider fallback.
The original role fixture does not substitute for a final hosted ACL attestation.

Quota impact:
- Meters: local CPU/disk now; future D1 rows/storage, private Worker calls and
  Render transport bandwidth under the existing correction limits.
- Expected delta: no hosted query, provider call, deployment, message or timer.
  Each admitted snapshot/edit uses one admission call plus one operation call;
  the existing 256/day snapshot and 256/day correction allowances are unchanged.
  The version-row payload is at most 100 bytes per stream plus SQLite row/index
  overhead. One relevant changed row updates one version row (a classification
  moved between streams affects both); no-op updates avoid version writes.
- Guard/measurement: <=16KiB requests, <=2KiB public output, <=4KiB native receipts,
  <=3 statements/operation and a 3s final write fence. With 150 unrelated streams,
  snapshot plus admission measured 1141 response bytes/51 read rows/6 admission
  writes; collaborator insert plus admission measured 1188 bytes/89 reads/20 writes.
  Snapshot itself writes no rows. Full-data storage and hosted cost/performance
  remain acceptance requirements; local timings are not hosted latency evidence.


The named event operation keeps the 16-member limit and members-plus-one row
charge. It uses a separate command with Grok's named-tool authority. The shared
invoker SQL still contains byte-identical Cursor ownership and scope checks for
Cursor's 64-member entrypoint. Parent creation and all attachments commit together;
conflicts, stale members, late races, expiry and unknown receipts retain the
original fail/rollback/no-replay behavior. Exact six-digit member timestamps and
source JSONB argument bounds are shared by both fixed entrypoints.

Twitch publication consumes supplied verified evidence and makes no provider
request. It preserves the original conditional SQL, selected primary/secondary
identity slot, target revision, observation/start limits, newer-observation guard,
existing VOD destination reuse and curated metadata. The existing observation and
archive triggers remain part of the same transaction. A replacement broadcast's
pending archive and compact snapshot timestamps match the original functions.
SQL uses the existing PostgreSQL folding profile; the final identity check keeps
the source JavaScript comparison. Millisecond fallback comparisons retain the
original input time separately from PostgreSQL's microsecond normalization.

The expanded source-oracle suite exercises the actual named consumer, original
caller/static SQL, original function definitions and restricted PostgreSQL role,
including shared live-state/archive effects and unknown commit acknowledgements.
The expanded correction suite now has 48 passing results. The endpoint still
reports `ready:false` pending discovery/HTTP/root integration and full migration
acceptance.

Quota impact for these added named operations:
- Meters: local CPU/disk now; future D1 rows and private Worker/Render transport.
- Expected delta: no hosted calls, provider queries, deployment, messages or
  schedule changes. Each attempt uses existing admission plus one native batch.
  Named events retain the existing 16-member/17-row-unit maximum; all correction
  and daily row caps remain unchanged. No provider allowance was added.
- Guard/measurement: three statements, 3s final deadline, 4KiB native receipt and
  2KiB public result. The original 16KiB HTTP limit stays; normalized event input
  is bounded at 24KiB and retains the original 64KiB JSONB argument check.
  A 16-member event including admission measured 1245 response bytes, 173 read
  rows and 85 writes. Twitch publication including admission and shared effects
  measured 1346 bytes, 129 reads and 24 writes, unchanged with 100 unrelated
  approved profiles. Full-data storage/latency/cost remain hosted acceptance gates.


Named classification corrections preserve the original host/classification
revision checks and outcome order: unchanged, established mapping, then audit
validation. An additional covering mapping index avoids scanning every row of a
stream type. The original metadata and unknown audit fields remain intact.

The old audit stays in D1. JSON1 copies its original number tokens; SQL compares
normalized trees using exact decimal text, decoded strings and array positions.
Object key order and numeric scale do not affect history deduplication. Canonical
JSONB size includes UTF-8, separator spaces and numeric scale. The final audit is
limited to 16 KiB; a large duplicate previous override may legitimately shrink.
Malformed histories and overflow preserve the prior row. No history is truncated.

The regression suite drives the actual named consumer against original PostgreSQL
and real local workerd/D1, including exact byte boundaries, large numbers, Unicode,
concurrent revisions, final-host rollback, expiry and unknown acknowledgements.
A near-limit 5,000-number duplicate history exposed excess comparison reads before
implementation was accepted. One grouped comparison reduced the isolated equality
workload from 100,029 to 30,007 local read rows while preserving the source result.

Quota impact for classification:
- Meters: local CPU/disk now; future D1 rows/storage and private Worker/Render
  transport. No hosted/provider call, deployment, message or timer change.
- Expected delta: the same two calls per admitted correction and existing
  256/day correction/768 row-unit caps. One mapping-index entry per classification
  adds storage and index maintenance on mapping inserts/updates. Full-data index
  size and hosted headroom remain migration acceptance requirements.
- Guard/measurement: three statements, a 3s final fence, 4KiB private receipt and
  2KiB public result. With a near-limit duplicate history and 150 unrelated
  mappings, the complete operation plus admission used 1,192 response bytes,
  35,102 read rows and 18 writes locally. Repeating this particular fixture for
  all 256 daily corrections would use 8,986,112 reads, 4,608 writes and 305,152
  response bytes; this is a representative scenario, not a bound on every JSON
  shape or total application traffic. Full hosted latency/cost remains unverified.


Native discovery now uses the actual `readDiscovery`/`readIdentities` contract
through `createNativeDiscovery` and the named `review_find_collaborators` consumer.
The shared service retains correction admission, a committed 20-lookups/Pacific-day
allowance, its ten-minute cache and request coalescing, provider opt-in, one API key,
and existing search/ordinary prepayment. The deployed serve/CLI factory remains
PostgreSQL; native endpoint readiness remains false pending restricted reviewer
transport, root wiring and the full migration gates.

The native readers preserve SQL visibility/approval/rejection predicates, exact
microsecond windows, alias ordering and first-eight rules, distinct peer evidence,
11 recent candidates, seven peers, two requested identities and ambiguous-owner
exclusion before the 50-identity limit. JSONB canonical byte gates remain 24,000
for discovery and 10,000 for hydration. Descriptions stay inside SQL; only original
384-scalar excerpts and clipping flags are returned. Cached Twitch observations
can correctly have a null YouTube channel destination.

The pinned PostgreSQL 17.5 / Unicode 15.1 profile is now registered in the native
schema, with immutable tables and source-function fingerprint gates. Activation
still requires hosted text-profile attestation. The local reference generator,
verified reference hashes and Unicode license remain unchanged. All 36,482
normalization conformance inputs still match the original PostgreSQL oracle.

Two failures found by the integration tests shaped the final implementation:
recursive query expansion reached SQLite's reference/preparation limit, and
retaining every growing normalized string prefix exceeded the original read
deadline on 11 distinct long descriptions. Normalization now keeps scalar output
slots and assembles their final values once, with statement-local deduplication
of identical windows and aliases. Each row retains independent alias/clipping
ownership. The declaration accepts separate mention/excerpt stages and a static
CTE prefix; inputs remain application-authored SQL with bound data.

A discovery read is one atomic three-statement batch. Candidate selection writes
a private singleton snapshot containing at most 11 selected 5,001-scalar source
prefixes and bounded host/leads, protected by a 512 KiB check. The second statement
produces excerpts and applies the original final payload gate; the third removes
the snapshot. No application record changes. Failure rolls back the snapshot,
and a lost response does not cause an automatic retry. Identity hydration uses
one read statement. Both paths retain the original three-second caller deadline.

The regression suite exercises the original PostgreSQL reader and source SQL,
real local workerd/D1, actual discovery service and actual YouTube client with
synthetic HTTP. It covers boundary timestamps, normalized and clipped mentions,
peer leads, rejections, limits, canonical overflow, ambiguous owners, cache and
coalescing, both search/upload flows, prepayment-before-HTTP, concurrent budget
behavior inherited from native quota tests, unknown acknowledgements and atomic
snapshot cleanup. These are local checks; hosted/full-database acceptance remains
open.

Quota impact for integrated discovery:
- Meters now: local CPU/disk only; no hosted/provider query, deployment, real
  accounting, timer or message changes. No environment files or real API keys
  are used by the local fixtures.
- Expected future delta: same 20 admitted cache misses/Pacific day and existing
  provider limits (20 searches/60 ordinary daily, 2/4 per invocation). One native
  reader RPC contains three SQL statements and two temporary-row writes in the
  measured fixtures; at most 512 KiB is held until the atomic batch finishes.
  Existing correction and lookup admissions remain separate bounded calls.
- Guard/measurement: one selected Japanese description plus 50 excluded records
  used 32,501 local read rows, two writes, 2,667 receipt bytes and about 76 ms.
  Eleven distinct long mixed Japanese/compatibility descriptions used 2,466,225
  reads, two writes, 19,287 bytes and about 1.1 seconds. Repeating those respective
  fixtures for all 20 daily lookups would mean 650,020 / 49,324,500 reads, 40
  temporary writes and 53,340 / 385,740 receipt bytes. These are workload-specific
  measurements, not a universal bound or evidence of hosted free-tier headroom.
  Full-data latency, provider headroom, total application cost and profile
  seed/storage cost must still pass before activation.


The authenticated correction HTTP handler now accepts an explicitly supplied
named native store with its own strong bearer token, without requiring an unused
PostgreSQL URL. Only trusted server composition selects the store; request
parameters cannot choose a connection, binding or arbitrary SQL. Omitted store
selection retains the existing restricted PostgreSQL factory and never falls back
to `DATABASE_URL`. Deployed serve/CLI selection and native readiness are unchanged.

Nine actual loopback HTTP/workerd regressions exercise setup without database
queries, disabled/default configuration, auth/Origin/protocol/body/schema gates,
source-equivalent snapshots and conditional writes, stale decisions, durable
limits after handler replacement, one-operation serialization, unknown admission
and write acknowledgements without retries, bounded output and store cleanup.
The original PostgreSQL oracle remains in the same test suite. These local
checks do not replace hosted endpoint or actual reviewer-client verification.

Quota impact for correction HTTP integration:
- Meters now: local CPU/disk only. No hosted queries, provider HTTP, deployment,
  schedule, service or real accounting changes; synthetic fixtures only.
- Expected delta after explicit activation: zero additional SQL per request;
  the existing native admission and named operation remain the only database
  calls. Setup/list/ping stay memory-only. Existing 576 daily admissions,
  768 row units, 240/hour transport and 24/hour tools-list ceilings are retained.
- Guard/measurement: tests verify admission persistence, denied-call caching,
  pre-dispatch validation and no replay. Requests remain at most 16 KiB and
  serialized tool results at most 2 KiB (8 KiB for discovery). The bound for
  normal tool payloads is 576 * 2 KiB = 1.125 MiB/day before framing; discovery
  shares snapshot admission and retains its existing lookup/provider budgets.
  Full hosted request volume, D1 read/write costs and headroom remain unverified.


Native Cursor batch lifecycle/writes now have an explicit authenticated transport
factory, `createCursorReviewerHandler`, backed by `createNativeCursorReviewer`.
It uses protocol `tsukimi-cursor-review/v1` with named `capabilities`, `claim`,
`scope`, `mutate`, `create_event` and `finish` operations. Each owned request
carries `batch_id` and `owner_id`; requests cannot choose roles, credentials,
bindings, SQL or extra outer fields. Capabilities perform no database work.

The interface retains the distinct Cursor grants, including identity approval,
48 atomic single-row mutations and the separate original 64-member event helper.
Ownership is checked inside each write transaction; a preceding `scope` read
never authorizes a later write by itself. Report-only mode allows claim/scope/
finish bookkeeping but rejects both product writers. Unknown acknowledgements
remain uncertain and never trigger server retries. A `finish(false)` result of
true means failure was recorded, and is not successful review completion.

The factory requires an explicit trusted store and a separate strong bearer
token. It does not install a route, read env files, open a connection or activate
serve/CLI. It allows at most two requests at once, rejects browser Origin and
non-POST/JSON input, bounds requests to 1 MiB plus 1 KiB envelope and responses
to 64 KiB, and retains a five-second body timeout. Closing rejects new work and
waits for pending operations before closing the selected store once.

Ten actual loopback HTTP/workerd scenarios cover disabled/auth/validation paths,
source-equivalent claim/write/finish, source permissions and identity approval,
atomic rollback, 64-member creation, report-only behavior, lost claim/write/finish
receipts, two-request concurrency, draining close and response byte limits.
Together with the original writer/lifecycle oracles, 65 focused results pass.
Structured evidence reads are implemented below. Remaining client/pinned-prompt integration, actual hosted reviewer
verification and full migration acceptance remain unfinished; readiness stays
false.

Quota impact for Cursor transport:
- Meters now: local CPU/disk only; loopback HTTP and disposable native/PostgreSQL
  fixtures. No hosted query, provider call, deploy, credential install or timer.
- Expected eventual delta: zero extra SQL around the existing native operation;
  source dispatch stays 24/UTC day, 64 IDs/batch and a 30-minute lease. At most
  two active requests; existing 48-mutation/99-statement/1-MiB and 64-member event
  limits remain. No lease renewal, retry loop, new service or admission table.
- Guard/measurement: auth/schema rejection before I/O, atomic permission and
  final-lease fences, byte/timeout limits and local receipts. Current fixture
  classification mutation: one call/981 receipt bytes/23 reads/8 writes; atomic
  64-member event: one call/644 bytes/2,632 reads/270 writes. These local cases
  do not establish full-data hosted latency or account-wide cost/headroom.


The named Cursor `read` operation now projects the nine source-granted public
tables through `createD1CursorReader`. It validates a fixed column/type/enum
catalog, requires bound filters, and checks current batch ownership in the same
SQL statement. Related public rows may supply evidence as in the original role;
this never expands the separate write scope. Private tables, SQL expressions,
role/connection selection and unknown fields are rejected before database I/O.

A query contains `table`, `columns`, `where`, optional `limit` and optional
exclusive UUID `after`. Predicates support `eq` (including explicit NULL), `in`
and numeric/UUID/timestamp ranges. Text/enum range ordering and JSON/array
predicates require their separate named lookup path; no implicit SQLite
case-folding or JSON numeric conversion substitutes for source semantics.
Invalid enum values fail instead of appearing as absent evidence. PostgreSQL
real predicates round to float32, and timestamp predicates preserve source
microsecond rounding and offsets. Rows paginate by their unique UUID key.

The response is `{rows,column_types,next}`. Values use the lossless native wire
format: UTC timestamps retain six fractional digits; JSON and arrays remain
text; booleans are 0/1. Audit JSON never passes through JS number parsing. The
reviewer client must interpret `column_types` rather than assuming ordinary
parsed JSON objects or millisecond Dates. Only requested columns are returned.

Queries have 1..64 rows, 1..32 columns, 1..8 predicates, at most 80 filter values
and 16 KiB input. SQL caps complete row JSON at 48 KiB, with a 128 KiB receipt
ceiling and three-second native deadline. Oversized pages fail intact; the caller
can narrow projections or page size. Individually oversized fields remain part
of the full migration's large-value handling requirement. No evidence is
silently truncated or accepted as complete. Cancellation, lost responses or
invalid receipts never trigger an automatic retry.

The actual HTTP/native/PostgreSQL suite verifies grants/types, source projections,
NULL/Unicode/enum/real/timestamp filters, related evidence, exact audit-number text,
pagination, ownership after completion/expiry, byte overflow, invalid input and
receipt failures. An indexed two-row fixture uses one RPC, 20 read rows, zero
writes and 391 receipt bytes. Actual reviewer-client/pinned-runtime integration and hosted acceptance remain
required; identity-text lookup is now implemented below. The source0096 scoped reverse reservation is now
implemented below. `evidence_reads:true` means the named structured read
is available; `ready:false` still denotes the unfinished full reviewer workflow.

Quota impact for structured reviewer reads:
- Meters now: local CPU/disk only; no hosted/provider reads, deployments, env or
  credential installation, schedule changes or real accounting.
- Expected eventual delta: one RPC/one SELECT per page and zero writes, with the
  bounds above. No extra authority query and no database work for capabilities.
- Guard/measurement: fixed grants, filters/projections in SQL, keyset pagination,
  row/input/result/receipt caps, deadline and local usage receipts. Full client
  query counts, data volume, account headroom and hosted latency/cost remain
  unverified; this local fixture is not a full-database performance guarantee.


The named Cursor `find_collaborators` operation now composes the source0096
reservation with the existing native discovery reader and original cached-only
service. Its server fixes the role to `cursor_batch_reviewer`; callers cannot
select a login, SQL, budget kind, provider mode or connection. A separate trusted
`grok_second_pass` factory rejects batch credentials and is not a scheduled
endpoint or activated client. Neither factory reads credentials or invokes a
provider. Report-only permits this evidence operation while product writes stay
blocked.

One atomic D1 batch verifies running batch ownership, the exact claimed stream,
lease and host eligibility, then uses the existing shared20/Pacific-day lookup
ledger. Hidden/unapproved/outside inclusive24h hosts return `out_of_scope`
without a debit; exhausted/future/missing budgets return `lookup_budget_denied`.
Provider pause and provider counters do not affect a cached lookup. The source
function definition is pinned, and final lease/deadline failure rolls the batch
back. D1 counts trigger writes in its receipt; validation accepts those counts
while requiring the exact complete disposition. Unknown/cancelled receipts
retain any possible committed debit and are never retried or refunded.

A local exclusive run lock precedes admission, including denied/failed attempts,
matching the pinned helper. Batch run identity is always the owner UUID. A fresh
cached-only service per call prevents cross-run reuse of evidence/admission;
repeated runs return `run_budget_exhausted` before I/O. This local fence does not
replace the global daily ledger or establish client activation. Source/native
response parity preserves all evidence except the already documented opaque
native revision token. Actual scheduled/batch client and pinned-prompt rollout,
full runtime wiring and hosted acceptance remain open.

Quota impact for scoped evidence:
- Now: only loopback HTTP and disposable PGlite/workerd databases; no hosted
  source/D1/provider calls, deployment, schedule change or real accounting.
- After eventual activation: one admission RPC/three statements per attempt;
  one existing discovery RPC/three statements after admission. At most20
  admitted lookups/day shared with other callers; at most24,000 canonical
  evidence bytes/lookup and8KiB output. Denials retain the existing per-run
  attempt fence; complete client cadence still needs final verification.
- Measurement: a successful local admission uses75read rows,14writes including
  transient helpers,555receipt bytes and leaves no helper rows.20such admissions
  would use280writes/day; discovery adds its existing bounded work. Full-data
  scan cost, hosted latency and account headroom are still unverified.


The named Cursor `lookup_identities` operation uses the same owner/lease gate,
source-granted projections,lossless wire values,UUID pagination and byte/deadline
bounds as `read`. It searches only `channel`,`channel_platform_link`,or
`external_streamer` identity fields. The query supplies `table`,`columns`,
`fields`,`terms`,`match` (`exact` or `contains`), optional `case_sensitive`
(default false),ordinary `where` predicates,`limit`,and exclusive `after`.
There are1..4nonempty terms of at most512Unicode scalars each. SQL combines the
named fields/terms with OR,then applies ordinary predicates with AND. The total
ordinary-filter/term allowance stays80values; the profile parameter is separate.

Choose explicit case sensitivity for exact platform IDs. Insensitive matching
uses PostgreSQL's pinned scalar lower profile,including dotted-I and sigma;
`contains` is a literal `strpos` equivalent. Percent,underscore and backslash
are literal characters. No wildcard,accent folding,NFKC or fuzzy match is implied.
Aliases are tested individually; they are never concatenated or silently copied
into a person's verified identity. Both registered platform slots and all review
statuses can be projected; pending/rejected rows remain discoverable to prevent
duplicates. A lookup result does not authorize approval or prove participation.

For example,an owned `lookup_identities` request can provide:

```json
{"table":"external_streamer","columns":["id","raw_name","display_name","review_status","platform","platform_channel_id","secondary_platform","secondary_channel_id"],"fields":["raw_name","display_name","aliases"],"terms":["猫汰つな"],"match":"exact","case_sensitive":false,"limit":64}
```

The original five folded identity-key indexes serve exact insensitive raw-name,
handle and channel-ID lookups; no new storage/index-maintenance writes are added.
Other allowed names/aliases are filtered in SQL. The shared SQL lower builder
also retains existing identity uniqueness/classifier semantics. Mismatched
profile metadata fails closed. Hosted source-profile attestation still precedes
activation. The scheduled reviewer client/permissions and immutable prompt/helper
installation remain separate unfinished work; no live route is installed here.

Quota impact for identity lookup:
- Meters now: local CPU/disk only; synthetic PGlite/workerd and loopback HTTP.
  No hosted/provider requests,deployment,schedule,credential or ledger changes.
- Eventual per-page bound:1RPC/1SELECT/0writes,64rows,48KiBrow JSON,128KiBreceipt,
  16KiBinput and3sdeadline. Full-client query counts/cadence/deduplication must be
  admitted and measured before activation; no new automatic research budget.
- Local evidence: exact raw-name lookup with200unrelated identities uses16reads,
  0writes and329receipt bytes. The structured2row read now has21reads/412bytes
  including profile-status metadata. All117affected integration results and
  database/worker typechecks/build pass. Full-data/hosted performance and cost
  parity remain unverified.


The actual batch-reviewer client is `scripts/automation-cursor-client.mjs`, a
Node standard-library CLI. It takes one JSON request on stdin, with dedicated
`CURSOR_REVIEW_URL` and `CURSOR_REVIEW_TOKEN` environment configuration. The URL
must use verified HTTPS and the exact `/internal/cursor-review` path, without
credentials, query or fragment. No positional arguments, DATABASE_URL, SQL
connection, role selection, proxy credential forwarding or browser session is
used. Importing the module is inert. This file has not been installed into a
reviewer environment; the original v1 immutable release and environment pin
remain unchanged, and no server route has been registered by this change.

Each explicit invocation makes exactly one POST. It validates the fixed outer
protocol/operation/ownership shape and UTF-8 input before dispatch, copies the
input bytes and sends them unchanged. Stdin is limited to 1 MiB + 1 KiB and five
seconds; HTTPS has a total 20-second deadline and a 64-KiB response limit. It
rejects globally disabled TLS checks, untrusted certificates, wrong certificate
hosts, redirects, compressed responses, malformed/truncated JSON and protocol
mismatches. There are no implicit capability probes, pages or retries. Success
prints the validated raw response envelope, retaining JSON-as-text, bigint text
and six-digit timestamps without a parse/stringify conversion.

Exit zero means a valid protocol response was received, not that the editorial
review succeeded. Interpret the named operation result: an unavailable claim
means no ownership, a false finish means completion was not acknowledged, and
finish(succeeded=false) returning true acknowledges failed work. Error stdout is
empty. Stderr is a compact safe JSON disposition with `retry:false`: exit2/
`not_attempted` for local failures, exit1/`rejected` for the handler's exact known
pre-execution rejections, and exit3/`unknown` for ambiguous HTTP/transport/write
outcomes. Retain unknown ownership/writes/accounting and reconcile through the
existing admitted workflow; never replay or finish automatically. Raw provider
errors, input values and credentials are not included in these diagnostics.

Three added actual CLI/TLS/workerd scenarios complete the owned claim/read/
identity-lookup/conditional identity+collaborator+classification correction/
atomic-event/readback/finish flow against the PostgreSQL source oracle, preserve
report-only semantics, and destroy the response after a committed write to
verify no retry or fabricated success. Thirteen transport cases additionally
cover configuration, byte/deadline limits, TLS, malformed/unknown responses and
lossless output. All94 affected results pass, including the existing native
cached-evidence, batch-prompt and frozen-runtime installer checks.

The scheduled-role client/interface, coherent next-version prompt/helper bundle
and root routing remain required. The Cursor Twitch helper is now ported below.
Do not install this client beside the old PostgreSQL instructions or treat the
Grok correction-only writer as a substitute for Cursor's source scope/grants.
Reviewer readiness remains false; all hosted/full-migration acceptance gates
remain open.

Quota impact for the actual Cursor client:
- Meters now: local CPU/disk and disposable TLS/SQLite/PostgreSQL fixtures only.
  Zero hosted/source/provider calls, deployments, schedules, secret installs or
  real ledger changes; source accounting stays at1,572,864bytes.
- Eventual delta: N explicit operations cause exactlyN HTTPS requests, with no
  hidden preflight/retry. Each has at most1,049,600request bytes/65,536response
  bytes; native per-operation SQL/row/deadline limits remain unchanged. These
  maxima are not a production-day budget or evidence of available headroom.
- Guard/measurement: the synthetic complete owned review used10HTTPS requests,
  3,527request bytes and2,289response bytes, with9D1calls,204read rows,47written
  rows and5,341D1receipt bytes. These include lifecycle and trigger effects.
  Full-client query volume/cadence, large-field behavior, data-scale cost and
  latency require the still-pending hosted admission and acceptance.


`createD1CursorTwitchWriter` now ports the original pinned Cursor static Twitch
statement into one atomic native command. The batch HTTP protocol and actual
HTTPS CLI expose it as `upsert_twitch` with `evidence`, `batch_id` and `owner_id`.
Trusted composition fixes the role; a separate scheduled-role primitive refuses
batch credentials and is not yet connected to a scheduled reviewer endpoint.
The original PostgreSQL SQL/Python helper and installed v1 bundle remain intact.

Eligibility matches that source statement: approved identity, visible live or
scheduled host, active approved owner, an existing linked chip, exact broadcaster
and either PostgreSQL-folded Twitch handle slot, the inclusive five-minute
observation window and exclusive36-hour expiry. Existing chip rejection does
not remove the original evidence link. This is separate from Grok's correction
policy and adds neither its host revision nor its JS-only identity check.
Timestamps retain microseconds; insert titles/thumbnails retain the original
512/2048-codepoint truncation. Updates preserve curated metadata and provenance.

A usable live/VOD destination or strictly newer observation returns
`{status:"deferred",applied:0,row:null}`; it never invents an applied result or a
broadcast-ID twin. Success returns one compact `{id,platform_video_id,status}`
row. Incoming insert scope is checked even when an ON CONFLICT update would be
a no-op. Preserved existing provenance is checked only for a matching update,
matching the original PostgreSQL BEFORE INSERT/UPDATE trigger order. Ownership
is still required for zero-row results. Final lease/deadline, SQL and permission
failures roll back the entire command. Lost/corrupt acknowledgements remain
unknown without retry; report-only rejects publication before D1 work.

The original SQL and0074role/guard functions run in PGlite as the direct-state
and outcome oracle. Sixteen added native/actual CLI scenarios cover primary and
secondary identity slots, Unicode, stale tokens, live/VOD conflicts, microsecond
boundaries, provenance ordering, batch versus scheduled ownership, concurrent
attempts, immutable input, rollback, lost receipts and the exact8KiB source
input ceiling. All150affected results, both typechecks and worker build pass;
shared Grok correction/live-state cases and frozen-runtime checks are included.
Full runtime, hosted, large-value, Auth/web, data-copy and cutover gates remain
open; no default runtime or installed automation has changed.

Quota impact for Cursor Twitch publication:
- Meters now: local CPU/disk only. Zero hosted/source/provider calls, deploys,
  schedules, credentials, new services or real accounting changes.
- Eventual delta: one explicit verified-broadcast correction uses one HTTPS
  call/one atomic D1 RPC with three statements, at most8KiB compact evidence,
  a five-second database deadline and4KiB receipt. No provider lookup, hidden
  retry or additional research cadence. Existing identity indexes are reused.
- Guard/measurement: source hash, fixed roles, profile/ownership/CAS/expiry/byte
  guards and real workerd receipts. Publication with200unrelated identities used
  one call,39read rows,11written rows and694receipt bytes. Full-data hosted
  cost/latency and total reviewer workload remain unverified.

## Current staging schema through migration 0104

The migration branch includes staging commit `3830041d` (release notes, category
directory snapshots and cookie-less cache representation fixes). The metadata
fixture now covers 77 application tables, 645 columns and 59 functions. The
original captured catalog remains unchanged. The provenance records exact SQL
hashes and offline derivation; this is not a fresh hosted schema/ACL capture.

The native release-note table preserves defaults, release-date uniqueness,
publication/status/array checks, microsecond timestamps and the published-date
partial index. Its seven local source-oracle/workerd results include the actual
0104 migration, all four seed releases, idempotent seed replay without replacing
edits, Unicode/nested JSON, numeric scale/large integers, INSERT/UPDATE rollback
and the exact 64 KiB uncompressed JSONB boundary. Auth/permission activation
remains blocked pending the full migration boundary.

The size trigger measures PostgreSQL's rebuilt binary JSONB representation,
including headers, entries, alignment and numeric storage. It requires the
existing PostgreSQL-text/native `encodeJsonb` wire format with unique, ordered
object keys; noncanonical keys fail closed. UTF-8 JSON text size is not a
substitute. It performs no temporary database writes. Before full copy, verify
rebuilt size for every source release note: an existing compressed PostgreSQL
datum can have a different `pg_column_size`. A pending import-attestation item
prevents treating that difference as resolved or silently rejecting a source row.

References: [PostgreSQL size semantics](https://www.postgresql.org/docs/17/functions-admin.html),
[JSONB serialization](https://github.com/postgres/postgres/blob/REL_17_STABLE/src/backend/utils/adt/jsonb_util.c),
[numeric representation](https://github.com/postgres/postgres/blob/REL_17_STABLE/src/backend/utils/adt/numeric.c).

Quota impact:
- Meters: no hosted changes; local CPU/disk only. The native runtime stays inactive.
- Expected delta: zero source/provider calls, exports, deploys, schedules or real
  ledger changes. The existing 1,572,864-byte metadata charge is unchanged.
- Guard/measurement: actual local workerd tests retain timings/read receipts.
  Synthetic boundary guards (up to 16,383 array entries) used at most 622,615
  reported read rows and about 220 ms in the recorded run. This is local evidence
  for rare writes, not proof of hosted database cost or site performance.

### Scheduled reviewer read/write compatibility

`createD1ScheduledWriter(binding)` retains the original `grok_second_pass`
column grants and the 64-member source event helper. It accepts no batch
credentials or caller-selected role. The separate batch factory continues to
require a live owner and checks both old and new stream scope. Conditional
mutations remain one atomic batch, at most 48 commands, with final membership,
five-second, and backward-clock checks. The scheduled factory installs no
credential, route, schedule or application runtime.

`createD1ScheduledReader(binding)` exposes `scope()`, `read(query)` and
`lookupIdentities(query)`. Its static descriptor contains exactly the 30 public
tables granted SELECT in the saved source catalog, including composite keys.
It does not infer grants for newer tables such as `release_note`; hosted source
ACL attestation remains required before activation. The batch reader keeps its
separate nine-table grant and ownership checks.

`scope()` captures all visible live/scheduled stream UUIDs, including far-future
schedules, and a database observation timestamp in one statement. The entire
result is rejected above 4,096 IDs; an overflow cannot become a partial success.
The result is a captured scope, not proof of completed review or unchanged data.
The native receipt cap is 256 KiB. No implicit second capture or pagination runs.

Scheduled pages return `{rows,column_types,next}`. The query names a granted
table and columns, 1..8 AND predicates (`eq`, `in`, `lt`, `lte`, `gt`, `gte`),
optional `limit`, and optional `after`. `after`/`next` are objects containing the
complete primary key, for example `{playlist_id:"<UUID>",position:10}`. Ordering
uses the complete key and explicit binary/C order for text. Limits are 64 rows,
32 columns, 80 filter values, 16 KiB request, 48 KiB projected JSON, 8 KiB cursor,
128 KiB native receipt and three seconds. Oversized data fails before egress;
the caller must explicitly narrow the projection/page. JSON and arrays stay
text, bigint fields and filters use exact signed 64-bit decimal strings, and
timestamps retain microseconds. Identity lookup reuses the existing verified
PostgreSQL text profile, source-matched folding, four-term cap and identity
indexes. No raw SQL or role/connection selector is exposed.

Source `real` values have two existing native representations: imported/clip
shortest decimals and classifier float32 values widened to double precision.
The reviewer readers and conditional writers compare their float32 rounding
intervals rather than assuming identical double values. Readback and new
reviewer confidence writes use the source shortest decimal. This does not
rewrite imported rows or change copy hashes. SQL real `IN` uses one bounded JSON
parameter to retain the 100-parameter database limit.

Run `node --test --test-concurrency=1 scripts/d1-migration/scheduled-reader.test.mjs
scripts/d1-migration/cursor-writer.test.mjs` for the PostgreSQL/source-role and
real workerd/D1 integration. Tests include full-grant drift, private/new-table
denial, far-future/empty/max/overflow scope, composite/date/text/UUID pagination,
bigint/JSON precision, mixed real storage, stale atomic writes, current batch
ownership, receipt/byte/cancellation limits, and no automatic replay.

Quota impact: these explicit factories remain unselected by deployed roots;
implementation and synthetic tests add no hosted usage. Representative local
4,096-ID scope: one RPC, 20,482 rows read, zero writes and about 168 KiB receipt.
Actual full-data scan cost, final transport and run-level budgets must be
included in hosted migration validation; this is not an account-wide quota
measurement or evidence of completed migration. No schedule, provider research
allowance, production data, Auth behavior or hosted runtime changes here.

### Staging 0105 title observation parity

The target catalog now contains 77 application tables / 647 columns. The two
nullable stream title-observation columns derive from the checked-in 0105 SQL
with an offline PostgreSQL catalog comparison; the original source capture is
unchanged and a fresh hosted schema/ACL attestation is still required before
transfer. The native snapshot writer derives the exact UTF-8 MD5 change detector
and original receipt time, revalidates them before dispatch, and writes them only
when the existing upsert changes a row. Status-only updates and unchanged
snapshots do not renew evidence. MD5 is not used for authentication.

The actual PostgreSQL/native ingestion suite has 22 passing results, including
new-field parity throughout the existing lifecycle cases, no-op update counters,
replay, rollback and forged prepared fields. The 1,000-row unchanged case still
writes only five receipt-bookkeeping rows. Source-granted read descriptors include
both columns; transfer/schema, typed adapter, reviewer and actual CLI checks were
rerun against this target. The expanded peer-party reader and reviewer package
remain separate unfinished work; this checkpoint does not activate D1.

Quota impact:
- Hosted delta: zero; all fixtures, source-oracle queries and workerd requests are local.
- Native delta: two scalar columns on existing writes, under 120 KiB additional
  request data at the existing 1,000-row ceiling; the original 1 MiB request cap
  still applies. No additional SQL statement, query cadence or provider call.
- Verification: unchanged snapshots retained the existing bounded write count;
  immutable local logs and catalog derivation are recorded with the migration evidence.

### Explicit party discovery reader parity

The native reader carries the current staging party evidence: exact title
observation, actual timing, a small shared event without duplicate host/peer
viewpoints, and ambiguity checks across every approved external and roster
mapping on each selected peer. Names use the pinned PostgreSQL NFKC/lowercase
profile; host-alias flags keep their original order. Public excerpt deduplication
precedes the two-excerpt limit. Both ordinary discovery and a fresh exact-host,
external-identity, peer read compare against the actual current PostgreSQL SQL.

The implementation uses five statements in one atomic RPC, with the original
three-second deadline and 512 KiB private snapshot limit. Selection, complete
peer mapping projection and name normalization occupy separate preparation
steps: nesting the normalization graphs exhausted SQLite preparation memory in
real workerd even for tiny fixtures. The private snapshot is removed in the same
transaction. Exact-title hashes are checked using selected full titles from that
same snapshot; private fields are stripped before the unchanged 24,000-byte
public discovery or 4,096-byte pair fence. Over-bound title/snapshot data fails
explicitly; full large-value compatibility remains an activation gate.

The authenticated reviewer operation and refreshed immutable package described
below now use this reader; the live installed workflow remains unchanged.
The full web/Auth/import/restore/hosted/cutover acceptance gates remain open.

Quota impact:
- Current hosted delta is zero; every SQL/HTTP fixture is local.
- Native discovery adds two private row updates per invocation, no additional
  network RPC or provider call: at most 40 such updates/day at the existing
  20-lookup allowance. Exact-pair dispatch needs its separate invocation fence.
- Representative local results: one selected / 50 excluded candidates used
  32,652 read rows, four temporary writes, 3,196 receipt bytes and about 82 ms;
  11 selected long descriptions used 2,466,186 read rows, four temporary writes,
  19,816 bytes and about 992 ms. These are finite fixture measurements, not
  production latency or daily-cost estimates. Hosted full-data sizing remains open.

### Authenticated fresh party rechecks and current reviewer package

Both native reviewer endpoints and their fixed HTTPS clients expose
`party_recheck` for one host/external/peer tuple. Batch requests carry the current
batch/owner and select only a claimed host; ownership and lease are checked in
initial selection and again at the final statement of the same atomic snapshot.
Scheduled requests retain the entire sweep's run UUID. A separate exclusive
local attempt file survives handler re-creation; denied, null and uncertain
outcomes consume that attempt. No retry, provider fetch, ordinary discovery
charge, arbitrary SQL or role selection is added. Public evidence retains the
source's 4 KiB fence.

The immutable v2 candidate now includes the current explicit-party reliability
policy, source-granted title observation columns and this named operation. The
previous frozen releases and actual installed PostgreSQL bootstrap remain
unchanged. Both server capability responses report `ready:false` unless the
worker sets `REVIEW_NATIVE_WRITES` to `on` or `report-only` (see the next
section).

Quota impact:
- Current hosted delta: zero. All HTTP/TLS/database tests use local synthetic
  fixtures; no deployment, credentials or automation changed.
- Replacement native operation: one RPC/four temporary writes per admitted
  pair attempt under the existing one-per-run policy. A 32-invocation cohort
  permits at most 32 pair RPCs, 128 temporary writes and 128 KiB public evidence
  plus protocol envelopes; this is not an execution-day ceiling.
- Local pair fixture: batch 881 read rows / 2,559 receipt bytes; scheduled 866 /
  2,556; each had one RPC and four private writes. Same three-second deadline
  and 512 KiB private snapshot ceiling. Full-data hosted row/CPU/cost evaluation
  remains required before activation.

### Reviewer write gate (`REVIEW_NATIVE_WRITES`)

In D1 mode the daemon's three native reviewer endpoints (`/mcp/corrections`,
`/internal/cursor-review`, `/internal/scheduled-review`) write only when the
worker's `REVIEW_NATIVE_WRITES` is exactly `on`. `selectWorkerBackend` reads the
setting on the D1 branch only; PostgreSQL mode never reads it.

| Value | `reviewers` | Cursor / scheduled | Grok corrections | Cursor batch dispatch |
|---|---|---|---|---|
| unset, empty, `off` | `{writes:"off",ready:false}` | `mode:"report-only"`, `ready:false` | `read_only:"on"`, `ready:false` | held |
| `report-only` | `{writes:"report-only",ready:true}` | `mode:"report-only"`, `ready:true` | as `off` | runs |
| `on` | `{writes:"on",ready:true}` | `mode:"write"`, `ready:true` | `read_only:"off"`, `ready:true` | runs |
| anything else | `{writes:"invalid",ready:false}` | as `off` | as `off` | held |

`report-only` is the soak state the v2 clients support: scheduled and batch
runs proceed (scope, reads, lookups, cached discovery accounting, batch
claim/finish) and propose corrections, and the server still refuses every
product write. The Grok corrections writer is ready only when it can write, as
on PostgreSQL, so it stays proposal-only there.

Batch dispatch needs `CURSOR_REVIEW_BATCH_ENABLED=true` and, in D1 mode, ready
reviewers; the loop reads the status every tick. A v2 batch run stops at
`ready:false`, so a batch sent then would spend a Cursor run and leave its group
`blocked='lease_expired'`. While held, nothing is sent and leases are not
expired, as with the flag off. Startup logs one warning when dispatch is held
and one when the value is unrecognised. PostgreSQL mode keeps dispatch on the
flag alone.

A closed write is refused before any D1 statement or admission: Cursor and
scheduled `mutate`/`create_event`/`upsert_twitch` answer HTTP 403
`review_report_only`; correction tools without `readOnlyHint` answer the tool
error `writer_unavailable`, as a read-only PostgreSQL role does. Reads and their
existing accounting (correction admission, evidence reservations, Cursor
claim/finish) are unchanged in every state. The token still decides whether a
route answers at all (503 `*_disabled` without one). `/health`, `/ready` and
`/monitor` carry `reviewers:{writes,ready}` in D1 mode; it does not affect `ok`
or `ready`. The native factories default to report-only and not ready, so a
composition that omits the mode cannot write.

`apps/worker/src/review/native-write-gate.test.ts` and
`apps/worker/src/lib/worker-backend.test.ts` cover the three endpoints and the
setting with a counting fake binding; `cursor-review-drain.test.ts` and
`serve-readiness.test.ts` cover the dispatch condition in both modes;
`worker-root.test.mjs` checks the composed daemon over HTTP on local workerd,
including a refused write with zero D1 calls, the `on` path reaching the native
writers, `report-only` refusing writes before D1, and dispatch held while the
reviewers are closed and released once they are ready.

Quota impact: refused writes cost no D1 statement; `on` keeps the existing
per-operation cost. Held dispatch sends no Cursor run and runs no dispatch
statement. `report-only` costs what the existing report-only mode costs: reads,
lookups and batch claim/finish, plus one Cursor run per dispatched batch within
`cursor_review__config.daily_limit`. No new timer, query or provider call.

### Explicit website profile and role storage

The actual session loader and shared OAuth profile helper use an explicit
profile store. Their default and the callback remain PostgreSQL; the native
store is available only through trusted injection. Supabase still verifies
the user. Role assignments never come from user metadata, and profiles have
no shared cross-user cache. Original callback redirects, deadline ownership,
public session-free cache routes and signup policy are unchanged.

Thirteen local source-oracle/workerd results cover exact profile/role DTOs,
concurrent callbacks, two-user isolation, five-attempt username conflicts,
anonymous and expired Auth without database work, malformed/oversized values,
uncertain committed inserts without replay, and deletion of an admitted
synthetic identity. A Unicode regression was reproduced first: a display-name
slice can split an emoji; native insertion now matches the source driver's
UTF-8 replacement bytes. Seventy-three existing auth, callback, admin, startup
and public-cache results, web typecheck and scoped lint also pass.

The existing `app_auth_identity` reference must already be admitted before
native signup. Deleting that local reference cascades to its profile and roles;
this does not establish delivery of Supabase account deletion into D1. Verified
identity admission, deletion propagation, all other website stores and explicit
root selection remain activation gates. No Auth schema or live setting changed.

Quota impact:
- Current hosted delta is zero; source parity uses local PostgreSQL and synthetic
  Supabase identities, with real local workerd D1. No deployment or provider call.
- Each native method uses one statement/RPC, a 16 KiB input fence, 64 KiB receipt
  fence and five-second wait inside the existing action deadline. Signup keeps
  the source's maximum five insert attempts and six indexed existence reads.
- The two-role local session fixture used one RPC, three read rows, zero writes
  and 1,298 receipt bytes. Hosted full-data latency and savings are unverified.

### Account preferences and atomic first-time setup

The actual profile, language, appearance, featured-channel, subtitle-preference
and onboarding actions now share an explicit account settings store. Auth,
validation, cookies, revalidation and existing rate limits remain in the actions.
The default factory still selects PostgreSQL. The native factory cannot modify
Auth IDs, usernames or role assignments.

Native setup claims `onboarded_at IS NULL` and appends at most twelve follows
inside one atomic D1 batch. The second statement uses the immediately preceding
claim's direct change count; a losing complete/skip request appends nothing, and
a failed follow insert rolls the claim back. Existing ordering gaps, hidden
featured-channel preservation, stored accents and theme choices match the saved
original PostgreSQL actions. An unknown reply is not replayed.

Thirteen source-oracle/workerd scenarios cover the actual actions and concurrent
complete/complete and complete/skip requests. Together with the profile suite,
26 integration results pass; 90 existing web results, typecheck and scoped lint
also pass. Supabase identity deletion delivery, remaining website stores and
hosted full-data/performance/cost/rollout gates remain open.

Quota impact:
- Current hosted delta: zero; local synthetic fixtures only, no live root change.
- Each settings save uses one indexed update/RPC. Setup uses at most two small
  channel reads and one atomic commit under the existing 20/IP/hour limit and
  first-time claim. No new schedule, Auth request or durable bookkeeping row.
- Maximum twelve-follow fixture: two RPCs, 62 read rows, 50 physical write rows
  including indexes, and 1,365 receipt bytes. Inputs/receipts retain 16/64 KiB
  fences and the native wait is five seconds within existing abort ownership.

### Watch progress, resume and history

The actual watch-history helpers, heartbeat route and account delete actions
can use an explicit native store. Their default remains PostgreSQL. The native
one-statement upsert preserves NULL live positions, five-minute restart
protection, the thirty-second depth difference, monotonic high-water mark and
the last known duration. The HTTP path still uses the session owner and always
returns 204; failed history writes do not refresh or interrupt the player.

Original PostgreSQL queries and real workerd agree on joined history DTOs,
watched-time filters (including microsecond boundaries), hidden streams,
pagination and NULL duration sorting. Facet counts match; equal-count ordering
is unspecified by the source and is not treated as a contract. Delete and clear
remain scoped to the profile, and a locally deleted identity cannot recreate
history through a late write. Delivery of real Supabase deletion is still open.

The test-first comparison caught a real joined-column error: D1 batch objects
collapse repeated SQL `id` names before Drizzle decodes them. The native list
now explicitly aliases stream and channel IDs. This fact is published in
`docs/agent-context/d1_batch_join_column_aliases.md` from canonical memory.

Quota impact:
- Current hosted delta is zero. Native selection is not activated and all data,
  HTTP requests and source queries in these checks are local synthetic fixtures.
- Existing heartbeat cadence/rate limit and one statement/RPC per operation
  remain unchanged. Read queries retain indexed profile scope and a 500-row
  page cap. Input/result fences are 16 KiB/1 MiB with a five-second native wait;
  more than 1,000 facet channels fails explicitly. Full-data sizing remains open.
- The 500-row page fixture used one RPC, 1,501 read rows, zero writes and 273,183
  receipt bytes. Indexed resume used one RPC/read row and 229 bytes. No hosted
  latency or savings claim follows from these local measurements.

### Music listening history

The actual play helper and action now accept explicit native storage. The
default remains PostgreSQL. One atomic native insert-or-recycle statement takes
the same newest 1,000-row snapshot, checks the five-minute performance/song/raw
track duplicate rules and durable sixty-play cap, then writes at most one row.
It recycles the snapshot's oldest slot, retaining older legacy rows untouched.
The original PostgreSQL adapter keeps its separate lock and subsequent snapshot.

Ten local source-oracle/workerd results cover exact slot selection, 999/1,000/
1,002-row histories, sixty admissions from 65 simultaneous attempts, duplicate
exclusion, rollback, uncertain replies, account isolation and the actual action.
The recent rail retains orphan IDs, inactive/rejected metadata, title fallback,
the 100-row cap and explicit unique aliases for joined IDs. Thirty-eight existing
playback/history/page tests, web typecheck and scoped lint pass.

Quota impact:
- Current hosted delta: zero; all fixtures are local and no runtime is activated.
- Future writer: one statement/RPC per existing play start, one logical row,
  under the same process and durable sixty-per-five-minute guards. No additional
  Auth call, background schedule, revalidation or ambiguous-result replay.
- At 1,000 retained slots, one accepted recycle plus its denied duplicate used
  two RPCs, 7,006 read rows, three physical writes and 414 receipt bytes. The
  100-row recent rail used one RPC, 101 reads, zero writes and 42,085 bytes.
  Commands/results are bounded at 16/512 KiB with a five-second wait. The scan
  cost must be included in the final hosted workload budget; no savings claimed.


## Website follows

`node --test scripts/d1-migration/web-favorites.test.mjs` exercises actual follow
controls/readers with real local D1 and original PostgreSQL queries. Default
storage remains PostgreSQL. Native inserts enforce the existing 1,000-follow
cap atomically; stale intent, rate/Auth guards, private/public invalidation and
owner scoping remain in the action. Reordering passes at 1,000 IDs through one
JSON-list statement and retains first-duplicate semantics.

The source-oracle run exposed an untyped CASE numeric-parameter error in the
original PostgreSQL reorder. The extracted source adapter now explicitly casts
positions to integer. The test reproduces the original error and verifies the
corrected source adapter against D1; the oracle's SQL or bind types are not
silently rewritten. The 1,000-ID update uses 7,999 reads/2,000 physical writes;
its 1,000-row joined reader uses 2,001 reads and about 211 KiB.

Quota impact:
- Current hosted delta zero: native factory is explicit and all tests local.
- Future RPC counts match each existing read/write operation. Atomic admission
  adds an indexed count capped at 1,000 rows inside the existing insert. No new
  Auth, schedule, retry or invalidation; same 60 toggles/minute process guard.
- Command/result fences are 64/512 KiB, 1,000 rows and five seconds per call.
  Receipts reject failures/unknown usage; no source fallback or uncertain replay.
  Final workload/latency/cost verification remains required before activation.


## Website playlist allocation and imports

`node --test scripts/d1-migration/web-playlist-allocation.test.mjs` compares the
actual shared helpers on native workerd with their saved PostgreSQL source.
The default source adapter preserves its transaction-scoped lock and separate
snapshot. Native create/add/import operations use two conditional statements
in one atomic batch, with no transaction emulation, persistent helper rows or
replay. Existing default playlists use one read; a raced default is created and
read atomically. The limits remain 50 lists per type, 200 music items and 50
stream items. Existing names/duplicate items still succeed at capacity.

Tests cover simultaneous final-slot admissions, raced defaults, legacy rows over
the cap, owner/type checks, order gaps, Unicode truncation and suffixes, import
metadata/skipped counts, foreign-key rollback, identity-bridge deletion and lost
or malformed receipts. Names retain the source distinction between JS values
returned to the caller and the UTF-8 values persisted by PostgreSQL, including
its uniqueness failure when truncation splits a surrogate. No source SQL or
parameter types are rewritten in the oracle; only its raw execute envelope is
adapted from PGlite to postgres.js.

Quota impact:
- Current hosted delta zero; explicit factory only, no runtime selection or calls.
- Future allocation replaces multiple transaction round trips with one two-SQL
  atomic RPC. Reorder is one SQL/RPC with a bounded JSON list. No new Auth,
  provider admission, cache invalidation, schedule or retry.
- Commands/results are bounded at 64/128 KiB and five seconds per RPC. Existing
  ownership/cap queries remain indexed; local receipts record their actual rows.
  Playlist content/settings/sharing paths and full hosted acceptance remain open.


## Website playlist content, settings, sharing and export

`node --test scripts/d1-migration/web-playlist-content.test.mjs` exercises actual
stream/music/shared/import/channel actions and the JSON export route against
saved original modules on PostgreSQL and explicit native allocation/content
stores on real workerd. Supabase session checks, validation, visibility, default
allocation, metadata mapping, YouTube admission, random token generation and
cache invalidation stay in the callers. All factories remain PostgreSQL by
default. No provider is called by the test; YouTube supplies a synthetic result.

The owner's music view retains tracks from pending channels; public sharing,
export and import resolution enforce full public visibility. Tests also cover
hidden/removed entries, another account's IDs, settings, share-token reuse and
revocation, duplicate/missing imports, 200 external references, case-sensitive
Twitch schedule prefixes, exact joined IDs/dates and private download headers.
Repeated SQL column names receive explicit aliases, including the export's
two uses of stream.title. An uncertain write is reported without replay and
invalid usage receipts cannot become a successful empty list.

Quota impact:
- Current hosted delta zero: local fixtures only; no binding/flag/deploy change.
- Each content method replaces one existing SQL/RPC. The 50-list × 200-track
  owner snapshot takes three calls, 40,253 read rows, zero writes and 4,785,618
  receipt bytes in the representative fixture; no query per playlist.
- Inputs are bounded at 64 KiB, and native calls wait at most five seconds.
  Control receipts are 128 KiB; ordinary content receipts 1 MiB; the full owner
  music projection allows 16 MiB/10,000 rows to retain the existing capacity.
  Over-bound legacy contents fail explicitly, not by silent truncation. Full
  source-data attestation and hosted latency/cost validation remain required.
- Existing per-user/global YouTube admission, Auth, schedule, cache effects and
  uncertain-result retry policy are unchanged. Web YouTube quota storage itself
  still needs native root composition before activation.


## Saved music preferences, resume and duration reporting

`node --test scripts/d1-migration/web-music-preference.test.mjs` compares the
actual preference reader and server actions with saved original PostgreSQL
source. Explicit native storage preserves the joined startup DTO, default/build
behavior, selected-track visibility and duration clamp. Saving settings for the
same track retains resume state; selecting another track or clearing selection
resets it. A late resume update cannot replace a newer saved track. Concurrent
resume initialization keeps one preference row.

Verified session ownership, administrator-only shared duration updates, separate
ingress/lookup/write allowances, identical-duration no-op and revalidation stay
in the actions. Tests cover malformed/unknown responses, pre-abort, missing or
deleted references and the existing local Auth identity bridge. Real Supabase
identity admission/deletion delivery remains a separate acceptance requirement.
Seven native integration results and 59 existing startup/playback/duration tests,
web typecheck and lint pass. Public music catalog/picker storage and complete
native website composition remain pending; defaults still use PostgreSQL.

Quota impact:
- Current hosted delta zero: all data/provider/session fixtures are local.
- Existing operation counts retained: startup preference one joined read;
  setting a track one eligibility read plus upsert; clearing one upsert; common
  resume one update, initialization at most three operations. Duration writes
  retain the existing thirty-per-five-minute admin allowance and no-op fast path.
- Commands/results are bounded at 16/64 KiB, one row and five seconds, with the
  current request abort signal and no replay/fallback. The startup fixture uses
  one RPC, four read rows, zero writes and 681 receipt bytes. No new Auth,
  provider call, background work or invalidation; hosted cost/latency unverified.

## Website music picker and artist tracks

`web-music-picker.test.mjs` runs the actual picker/artist/local-track helpers and
local-track server action against real workerd D1, comparing immutable original
PostgreSQL queries. The public300s cache, coalescing, per-user favorites and
favorite-before-LIMIT path above1000 rows stay in the caller. Native storage
uses one read statement per original operation, a JSON ID filter for up to1000
favorite channels, unique joined-column aliases and the source NULL ordering.
Binary Unicode ordering matches the local C-locale oracle; hosted source
collation attestation is still required. Artist lists allow10000 rows plus an
overflow sentinel and fail rather than truncate. Input64KiB, picker1MiB,
favorites/local lookup128KiB and artist4MiB receipts bound individual calls;
a5s wait carries the caller abort. Invalid/unknown receipts are neither cached
nor replayed. Existing default selection remains PostgreSQL.

The1002-track synthetic fixture returns the favorite outside the anonymous cap
in one RPC/4008 reads/about372.5KB; the1000-channel narrow favorite lookup uses
one RPC/3000 reads/about74.1KB. These local measurements do not establish hosted
latency, full source cardinality/large-value compatibility or savings. No
hosted call, binding, Auth, source data or deployment changed.

## Public song catalog and index API

`web-song-catalog.test.mjs` compares original PostgreSQL helpers with the actual
D1-backed browse, relevance search, detail, performance list and JSON API. The
300s cached query/tag and public API cache header remain; kana/artist matching
and48-row relevance pagination stay in the shared caller. Source catalog
visibility intentionally differs from the picker: these reads filter performance
approval/activity and retain existing channel and standalone-song behavior.

Native page+count use the same two statements in one read-only batch. Other
operations use one statement. Counts keep PostgreSQL int4 bounds. Raw aggregate
timestamps preserve the original UTC strings, including microseconds; mapped
performance columns retain Date DTOs and NULLS FIRST descending order. The local
55-song fixture returns48 cards plus total in one RPC/340 reads/about13.4KB.
The explicit index/per-song ceilings use10001-row sentinels and reject overflow;
large detail receipts also fail. Source collation/timezone/cardinality and
large-value compatibility still require full hosted admission/attestation.

Quota impact: no hosted usage change or provider requests. Default remains
PostgreSQL; no deployment, source mutation, Auth, timer or binding changes. Input
16KiB/5s wait/current abort and receipt ceilings(index2MiB, page512KiB,
detail1MiB, performances4MiB) are checked; invalid/uncertain receipts propagate
without retry or fallback. Local checks do not prove hosted latency or savings.

## Administrative song metadata and merges

`web-admin-song.test.mjs` executes original PostgreSQL and native D1 through the
actual admin actions/detail helpers. Authorization, FormData validation, tag
normalization, original-artist policy and existing invalidations stay in callers.
Metadata, tag replacement and song-index maintenance commit in one seven-statement batch. Merge copies
the tag union, moves every source performance (including pending/rejected and
inactive rows), then removes the old song in one five-statement batch. The same
existence/source-count gate protects every write; missing or over-bound sources
cannot partially mutate. Competing merges have one winner. Injected late tag
failure rolls back metadata; uncertain committed replies do not replay or
invalidate. Exact UUID case handling and all detail fields match the source.

Native merge admits at most10000 source performances and10000 source tags;
counts only decrease after admission, so the repeated guard stays valid during
a successful batch. Detail uses the three source reads in one RPC, with a10001
tag sentinel. Full source cardinality remains an activation gate. The50-tag
fixture detail uses1RPC/57reads/1666bytes; a4-performance merge uses1RPC/68reads/
14physicalwrites/924bytes. Full snapshot comparisons normalize storage encodings
(JSON text/booleans/timestamps), while caller DTO comparisons are exact.

Quota impact: current hosted delta0; explicit native only, defaultPG. No Auth,
source, binding, deployment, timer or provider change. Existing admin call and
invalidation frequency;64KiB command,5s/current abort,128KiB write receipt and
2MiB detail bounds. Real hosted latency/headroom/savings remain unverified.

## Performance moderation and pending review

`web-performance-review.test.mjs` executes the original PostgreSQL actions and
review helpers against PGlite, and the explicit native adapters against real
workerd D1. Single approval/rejection, bulk approval/rejection, pending counts,
reason groups, 50-row pages and short song suggestions match the source.
Authorization, validation and invalidation remain in the shared callers. UUID
lookup is canonical, while action results preserve the supplied UUID spelling.
Joined column aliases, Date decoding and NULL-first descending scores are
verified against the original DTOs.

Bulk approval reads only the requested maximum 50 IDs, then inserts songs and
updates still-pending performances in one conditional atomic batch. A competing
approval or rejection cannot create an orphan song or revive a rejected row.
Late failure rolls back the complete batch; canceled, invalid and lost committed
receipts do not trigger replay, PostgreSQL fallback or invalidation. After adding the song index, the local 50-approval fixture uses two calls,
6,283 reads and 1,670 physical writes. Index-inclusive costs replace the earlier
mirror-only measurements. A review page uses one call, 159 reads and 18,363 bytes.

Long song suggestions now use a locally verified postings index with the same
PostgreSQL Unicode/CRC tokenizer, float4 similarity and explicit 0.3 threshold.
Short-query ILIKE wildcards retain the pinned text profile. Approval, title edits,
playlist insertion and import maintain postings inside their existing atomic
batches; deletions cascade, and dirty markers reject stale search. Import replay
verifies both source rows and derived postings.

`song-search-runtime.test.mjs` covers source pg_trgm parity, CRC collisions,
threshold edges, ranking, query plans, dirty/over-budget rejection, writer
atomicity and unknown receipts. The hard 20,000-posting ceiling avoids a broad
catalog scan. Common queries in a synthetic 10,000-title catalog exceed that
ceiling and fail explicitly; real catalog size, source threshold/collation and
usage must be attested before activation. The synthetic 200-video playlist job
uses 42,954 reads and 8,913 physical writes, including index maintenance. No
claim of universal performance or hosted savings follows from these fixtures.

Quota impact: zero hosted delta; PostgreSQL is still the default. Synthetic local
fixtures and explicit native dependencies add no provider calls, deployments,
subscriptions or recurring tasks. Inputs, statement counts, result rows/bytes,
five-second waits and caller cancellation are bounded and receipts checked.

## Release-note public and administrative runtime

`web-release-notes.test.mjs` compares frozen original PostgreSQL read/actions and
admin pages with the actual caller modules using explicit workerd D1 storage.
The public one-day cache and tag, published-only 60-row limit, admin 200-row
limit, editability/Auth guards, unique-date errors and invalidations are
preserved. Publishing keeps the first publish timestamp across edits;
unpublishing clears it. Each save/delete is one atomic statement. Missing,
canceled, invalid or lost acknowledgements do not replay a write or invalidate
caches as though it succeeded.

Ten integration results cover exact DTOs, multilingual values near the input
size limit, publication lifecycle, races, guard failures and missing RETURNING
acknowledgements. Maximum application-valid notes at the 200-row admin limit
produce 10,056,984 receipt bytes, 201 read rows and no writes in the local
fixture. Row-wise receipt accounting avoids allocating a second serialization
of the entire result.

Memory compatibility remains an activation gate. A source-valid note filled
with control characters produced a 423,189-byte receipt; 200 such rows would
extrapolate to 84,637,800 bytes before parsing and DTO allocations, against the
Worker's 128 MB memory limit. D1 returns JSON as text, which can temporarily use
more memory than PostgreSQL's decoded JSON result. These inputs are not
certified safe by the local application-valid fixture. Full source size and
compression attestation or a verified projection/memory solution is required
before selecting the native website backend.

The [current Workers limits](https://developers.cloudflare.com/workers/platform/limits/#memory)
document the memory ceiling per isolate, shared by concurrent requests; verified
September 29, 2026. A single-request local result does not prove concurrent
hosted memory safety.

Quota impact: no hosted calls, writes, deployments or recurring work. The
PostgreSQL store remains default. Existing source row limits, cache cadence and
single-attempt semantics remain; hosted latency, memory headroom and savings
still require full migration acceptance.

## Curated channel-playlist website reads

`web-channel-playlists.test.mjs` compares the frozen PostgreSQL module with the
actual list/detail wrappers using real workerd D1. Channel ownership, hidden
rows, the list-only YouTube predicate, item-count/title and position ordering,
nullable fields and Date decoding match. Metadata and items share one atomic
read batch; both statements independently enforce channel and visibility.

The 200-item fixture uses one RPC, 203 reads, zero writes and 23,443 receipt bytes.
The native path uses 1,001/10,001 sentinels to reject rather than truncate a list
above 1,000 playlists or detail above 10,000 items. Existing imported cardinality,
large text values and source collation still require acceptance. PostgreSQL
remains default; unchanged wrappers retain build-time skipping. Invalid inputs,
abort and missing/lost/over-bound receipts do not retry or fall back.

Quota impact: no hosted calls, writes, deployments or cadence changes. One native
list RPC or one detail RPC with two read statements; 4MiB receipt and 5s abort
bounds. The website never calls YouTube to render this stored snapshot.

## Public event badges and social thumbnails

`web-public-event-og.test.mjs` compares the actual callers against frozen source
PostgreSQL. Event sizes count all distinct member channels; displayed participants
still obey visibility, organization exclusions and the exact six-hour timestamp
window. Per-channel selection and the stable live-first 30-item cap match source.
Native SQL limits after ranking, so only the final display rows cross the wire.
An explicit materialized event aggregate avoids re-counting the same event for
every participant: the 40-channel fixture fell from 3,520 to 401 D1 reads, returning
6,929 bytes with zero writes. A regression guards the query cost.

Social thumbnails retain roster precedence even for null thumbnails, then
approved unexpired external broadcasts, then approved visible YouTube clips.
The shared stream predicate is adapted to case-sensitive SQLite GLOB for the
Twitch schedule prefix. Expiry, moderation, public read caching, build skipping,
request abort and invalid/lost receipts are covered. Defaults stay PostgreSQL.

Quota impact: no hosted usage. One read-only native request per existing cache
miss; at most 30 event rows or one thumbnail, 128KiB receipt, 64KiB input and 5s
request deadline. No provider call, retry, poller, invalidation or deployment is
added. An additional 3,000-clip regression verifies three to five reads by using both
allowed platform index keys, preserving source platform-agnostic clip matching.
D1 current time has millisecond resolution; the frozen-clock expiry fixture
proves stored microsecond comparisons and strict expiry, not sub-millisecond
current-clock equivalence. Whole-source sizes, read cost, root integration and
hosted acceptance remain full-migration gates.

## Auth identity admission and terminal deletion

`auth-identity.test.mjs` covers the actual successful Supabase callback and
ordinary session against local D1. Callback identity admission is atomic with
profile creation; normal sessions add no admission writes or Auth calls. A
named trusted deletion operation validates the captured Auth/profile pair and
creates an immutable tombstone. An account with at most 25,000 descendant rows
(above the sum of every application cap, 22,145) is removed by FK cascades in
that same batch; a larger one (only the uncapped watch-history and block
families can make one) is sealed in that batch and drained by the same command
in steps of at most 5,000 rows. Delayed admission cannot revive it. Exact
replay, operation collisions, all account child families, the per-family cap
inventory, a maximal account, seal and drain, late rollback and lost replies
are tested. See `docs/runbook-d1-auth-identity.md` for the capacity table,
the unreachability argument and activation gates.

Quota impact: zero hosted calls or changes; no deletion endpoint, source trigger,
service or timer is installed. Locally a 1,000-history + 1-favorite deletion uses
4,022 reads and 1,006 writes; a 25,000-row maximal account 100,436 reads and
25,005 writes in one batch; a drain step at most ~20,200 reads and 5,015 writes.
Hosted latency remains an acceptance gate.

## Viewer-history pruning and clip span maintenance

`worker-operators.test.mjs` compares the actual pruning and clip-span commands
with frozen PostgreSQL behavior. Native pruning includes five-minute conversion,
late-sample rollup merges, expiry, cursor progress and exact post-write checks in
one atomic batch. Temporary bounded command/expected rows are removed before
commit. A fresh D1 size receipt supplies the target-database capacity guard;
it does not measure PostgreSQL cluster storage. Missing or stale control/receipt
state cannot authorize conversion. Failure rolls back and unknown replies stop.
Clip spans preserve flags, dry-run mode and existing aligned metadata through
bounded keyset pages. Both commands are exposed through explicit native CLI
selection; archive and clip-history backfills remain separate unfinished ports.

The sparse 6,000-sample fixture uses two calls, 228,036 reads, 24,011 physical
writes and 4,279 receipt bytes. Those fixture costs must enter the whole-worker
usage model before activation; local timing is not a hosted performance promise.

Quota impact: zero provider calls or hosted changes. Existing maintenance cadence
and total work budgets are unchanged; no new schedule, service, retry or deploy.

## Native website composition, clips, notes and quota

`withNativeWebStorage` now selects the existing native stores through one trusted
request scope. The public request entry remains PostgreSQL. Native scopes reject
unported PostgreSQL calls and cross-request statement reuse; existing caches keep
their TTL and coalescing while separating database namespaces. Bounded detached
fills use an independent child lifetime. The composition suite includes actual
Next cache behavior and the successful Auth callback boundary.

Public clip readers preserve frozen PostgreSQL DTOs and visibility. The measured
60-clip fixture returns391,098bytes in two calls, with12,455read rows and no writes;
an indexed talent lookup uses49reads instead of3,039. Private clip state is covered by the later checkpoint below. Notes preserve
ownership, capacity refusal and ingress limits.
A native size sample and atomic reservation command use two calls; the measured
create costs29reads/eight writes. Source capacity measurements cannot authorize
native capacity. Historical notebooks above500must be handled before cutover.

Website YouTube hooks now select the current request's ledger on every invocation.
The Pacific-day ceiling,30-second balance cache and strict admission remain shared
with the native worker. Unknown receipts deny further optional work; the bounded
legacy success observation survives foreground completion without extending other
request work. A balance read followed by strict admission costs two calls,
46reads/nine writes and843receipt bytes in the local fixture.

The four new integration files pass41results together. Scoped source-oracle,
existing action/cache tests, web/DB typechecks and lint are recorded separately.
These local results do not establish hosted latency or savings, and the remaining
reader/writer ports, Auth delivery, complete copy and cutover gates still apply.

Quota impact: zero hosted calls, deployments or recurring activation. Existing
cache/ingress/API cadence stays unchanged. Native statements, response bytes and
deadlines are bounded and measured; full-size hosted acceptance remains pending.

## Product feedback

`web-feedback.test.mjs` runs the actual submit action and protected admin page
against frozen source PostgreSQL and local workerd. Sender HMACs, honeypot,
validation, localized refusal, 3/min ingress, 30/profile, 10/anonymous sender,
200/rolling day and 2,000-total ceilings are preserved. One native statement
atomically admits and inserts. Unknown acknowledgements do not retry; the admin
page checks authorization before reading its newest 50 private reports.

Seven integration results, nine existing action tests, web typecheck and scoped
lint pass. The full 2,000-row refusal fixture reads 2,004 rows in one RPC with no
writes and a 185-byte receipt. There is no path/tag invalidation or background
work. PostgreSQL remains the default.

Quota impact: zero hosted calls or deployment. Native submission uses one RPC
per existing rate-admitted attempt; admin reads use one RPC per existing visit.
Input is bounded to 16KiB, write receipts to 4KiB, private read receipts to 1MiB,
and operations to five seconds. Hosted acceptance remains part of full cutover.

## Stream reads, private clips and WebSub routes

The native stream reader now covers home/live/upcoming/archive/channel/watch,
calendar, sitemap, directory and category queries. Original PostgreSQL DTOs,
visibility, timestamp precision and all17cache contracts are compared locally.
Subtitle badge fills retain the five-minute cache, four-second stale fallback,
namespace separation and detached lifetime. Thirteen native results and23existing
checks pass; three external-PostgreSQL catalog checks remain skipped in this run.
A30,000-stream fixture uses147read rows for36archive cards and263for home.
Exact totals/facets/options still depend on corpus size and cold-fill frequency;
they require current traffic/headroom acceptance before activation.

Private clip actions/readers preserve owner scope, visibility, ordering, existing
rate limits and revalidation. Atomic admission protects the2,000favorite ceiling;
private state never enters shared caches. Seven native results, nine public-clip
regressions and17existing checks pass. A2,000favorite page reads12,002rows in one
RPC; the existing uncached request rate must be included in hosted cost checks.

Actual WebSub GET/POST routes use native verification/inbox/snapshot/quota stores
inside the trusted context. Fourteen native and41existing results pass. Duplicate
callbacks retain one lookup and zero API calls; one new talent callback in the
3,000channel fixture uses six RPCs,227reads/57writes and three synthetic Google
calls. Native bodies have a1MiB/30second bound requiring real payload acceptance.
No hub request or hosted callback was sent by these tests.

Feedback insert acknowledgements now cross-check returned IDs against change and
write counters. Regressions were written first; seven results pass with no retry
on an ambiguous committed response. The combined web typecheck passes.

Quota impact: no hosted calls, deployments, subscriptions or recurring activation.
PostgreSQL remains default. Existing cache/ingress/provider cadence is preserved;
local receipt bounds do not establish hosted performance or full migration cost.

## Auth source deletion and identity seed/restore

The inactive Auth bridge captures source hard deletions into a private retained
outbox, claims at most five events per existing worker callback, and acknowledges
only exact native terminal receipts. Source claims survive restarts and uncertain
responses; recovery is read-only by default and uses original identities. The
source SQL is unapplied and requires current managed-role/trigger attestation.

The identity manifest is captured inside the same repeatable-read transaction as
the future application export. Seed/finish generation fences refuse stale or
orphan identities and reconcile lost replies. `identity-ready` proves only the
identity gate; the full application copy, hashes, derived indexes and restore
acceptance remain separate requirements.

Fifty-one affected integration results pass, including real PostgreSQL17
concurrency, actual workerd and worker roots; worker/database typechecks and
worker build pass. See `docs/runbook-d1-auth-identity.md` for explicit limits,
recovery commands and remaining source installation/hosted deletion-lag gates.

Quota impact: zero hosted calls, source DDL, deployments, services or timers.
The disabled option uses the existing daily-job callback; its maximum source
cadence is96claims/day, with five events each. These are ceilings, not approved
usage: actual source protocol/target cascade headroom and propagation lag must
be accepted before activation. No per-session Auth request was added.

**Superseded on 2026-10-01** by the owner's decisions (record in
`docs/d1-migration-attestations.md`): no outbox. Deletion is an operator
runbook, D1 first (`tsukimi-worker auth-identity-delete`, then the Supabase Auth
user); a native daily job only reports identities whose Auth user is gone.
Historical orphan profiles are left out of the copy and their Auth UUIDs barred.
The seed reads `auth.users` in the export snapshot, with empty events. The
readiness ledger resolves `auth-boundary` as `accepted`; `buildSchema` now
reports the runtime ready. Evidence: `auth-identity-delete.test.mjs`,
`auth-identity-reconcile.test.mjs`, `copy-orphans.test.mjs`.

## Chat activity and remaining core stream readers

Actual public and favorite chat activity now selects native reads in the trusted
context. The public30day/50message and private90day/150message contracts retain
their distinct moderation filters, null/missing behavior, timestamp boundaries,
visit grouping and money fields. Six source/workerd results and14existing checks
pass. Index selection was repaired after a30,000unrelated-event regression;
a public log costs258reads, while the full public rail costs120,975reads.
That rail ×96cold fills/day is11.61Mreads/day per cache population pattern and
remains a hosted traffic/headroom gate. No chat-body JSON or photos are exported.

Actual collaborator lookup and live-stream API also have native reads. Five
source/workerd results preserve lookup tokens and24live slots, PostgreSQL null
ordering and the existing300s/30s caching. A100channel lookup reads297rows;
the120live-row fixture reads589rows. Combined web typecheck and scoped lint pass.

Quota impact:0hosted calls, deployments or activation. Existing cache/cadence and
private access checks remain unchanged; projected SQL, receipt/deadline guards
and no-retry unknown outcomes bound each call. Full source/hosted acceptance is
still required before switching the runtime.

## Welcome, settings and public roster index

The actual welcome/settings pages and channel index route use native public
roster projections within the trusted context. Auth/onboarding redirects and
anonymous zero-query settings behavior are unchanged. The settings picker still
limits400channels; welcome and JSON return the complete admitted roster with an
explicit1,000row overflow refusal. Five source/workerd integration results,
combined web typecheck and scoped lint pass. Display component props were tested
locally; the eventual hosted browser gate is still required.

Quota impact:0hosted calls/deployments. One existing read per eligible page or
cold index; no newcache/Auth/polling. The404channel index uses810reads/90,595bytes;
the existing300sCDN/SWR policy stays unchanged. Full roster/text size and hosted
traffic/cost remain activation gates.

## Worker request cadence (PR 1: send less)

Shared worker code, so it runs on PostgreSQL production first; no new suite, new
cases in existing ones. Every rule has an off switch that restores the previous
behaviour exactly.

- Chat flush policy (R1). The 8 s timer stays; paid rows and pinned messages flush
  on the next tick, other rows within 30 s, the "chat seen" counters on change and
  counter-only changes every 5 minutes, all timed on a monotonic clock
  (`performance.now()`), so a wall-clock step moves no write. `chat-storage-runtime.test.mjs` adds a
  case: after the first visible write, non-paid rows send no batch before 30 s,
  then one batch carries the rows and the state; its bundle's `performance.now()`
  advances with every simulated step and never steps back. The periodic-unknown case is
  unchanged and passes. Off: `CHAT_EVENT_FLUSH_MAX_DELAY_MS=0` and
  `CHAT_AGGREGATE_HEARTBEAT_MS=0` (`CHAT_URGENT_FLUSH_MAX_DELAY_MS` defaults to 0).
- Channel metadata cadence (R2). channels.list at most every 6 h per link; other
  polls read playlistItems(`UU…`) and videos.list only. `poll-loop-runtime.test.mjs`
  adds a second poll within 6 h: two more Google requests and two more admissions,
  profile fields kept. `ingest.test.mjs` adds an apply without channel metadata,
  which leaves description, avatar, banner and `media_refreshed_at` untouched in D1
  and the PostgreSQL oracle (green before and after: it guards existing
  behaviour). Off: `CHANNEL_META_REFRESH_MS=0`.
- Clip memory (R3). Settled RSS feeds are skipped, "not on roster" source verdicts
  are remembered against the exact YouTube link set, and `last_rss_polled_at` is
  stamped in one statement per 90 channels. A verdict is recorded only when
  YouTube answered with an item whose owner is not linked; "no item" is never
  recorded, since the video may become available. A pass settles when it attempted no
  clip write, deferred nothing, had no failed source lookup, threw nothing, and
  completed enrichment for every enrichment id (not skipped, no batch cut short
  by a quota deferral). So a feed whose unstored uploads were all definitively
  rejected settles; its record lives 24 h, or 2 h after a Twitch-source miss or
  a source YouTube returned no item for (the memory-off path rechecks those every
  30 min), and never past the expiry of a remembered verdict the pass used.
  `clip-jobs-runtime.test.mjs` adds
  `stampRssMany` bounds and a lost acknowledgement that is not retried; the link
  snapshot's bound, cache and 5-minute reuse; three sweeps over identical feeds,
  where the third sends only selection, aliases, roster tokens, the link snapshot
  and one stamp batch (5 requests) and the final clip state equals a
  `CLIP_FEED_MEMORY=off` run (trigger-written `clip_channel.updated_at` excluded);
  two sweeps over identical feeds holding rejected unstored uploads (no source
  link, an owner not linked, a Twitch miss), where the second sends the same 5
  requests, no provider call and no YouTube admission (12 requests, 3 Google
  requests and 3 admissions with `CLIP_FEED_MEMORY=off`) and the final state
  equals the off run; and a link added between sweeps attributed on the next
  sweep.
  `clip-ingest-runtime.test.mjs` runs without the memory and is unmodified. Off:
  `CLIP_FEED_MEMORY=off`.
- `external-live-worker-runtime.test.mjs` binds the adapter's new
  `fetchUploadStreams` on its fixture like the other adapter methods, and adds a
  case: replacement discovery of a UC channel sends playlistItems and videos.list
  without channels.list, and `CHANNEL_META_REFRESH_MS=0` restores channels.list.

```sh
for f in chat-storage-runtime poll-loop-runtime ingest clip-jobs-runtime clip-ingest-runtime external-live-worker-runtime; do
  env -u NODE_TEST_CONTEXT node --import ./scripts/d1-migration/d1-limits-preload.mjs --test-concurrency=1 --test scripts/d1-migration/$f.test.mjs
done
```

Quota impact: 0 hosted calls or deployments for the tests. In production the
change only removes requests. Plan estimate for these three rules: about 86K fewer
worker transport requests a day (R1 18.6K, R2 9.2K, R3 58.7K; R3 depends on the
share of feeds that settle: a feed settles once a pass completes its enrichment and
rejects or already holds every upload, and stays unsettled while enrichment is
quota-deferred or skipped)
and about 18K fewer YouTube units a day. Before the cutover the same cuts fall on
PostgreSQL (chat-state updates, clip reads and stamps, link lookups); the plan's
pg_stat_statements step after release measures them.

## Worker request budget (PR 2: D1 transport)

Dormant D1 path only; PostgreSQL behaviour is unchanged.

- Request meter (R6). `createRemoteD1` takes `onDispatch`, called once per HTTPS
  attempt after it settles (`{mode, statements, bytes, ok, ms}`); observer errors
  are swallowed and nothing is resent. Only `selectWorkerBackend` in D1 mode
  attaches `lib/d1-transport-meter.ts`, which counts requests, statements,
  failures and bytes per producer label (AsyncLocalStorage: `poll`, `status`,
  `classifier`, `mentions`, `maintenance`, `repair`, `chat`, `review`, `startup`
  and the `runPeriodic` labels) since boot and per hour, and logs
  `d1.transport: hourly` with a monthly projection (hour x 720), as a warning above
  `D1_MONTHLY_REQUEST_WARN` (default 4,500,000). `/monitor` carries `d1Transport`
  from memory in D1 mode only. Until a meter is attached `withD1Label` is a plain
  call, so the PostgreSQL daemon never enters it.
- Poll-tick prelude (R4). A native tick sends one batch: the two WebSub drain
  UPDATEs, `readYouTubeQuotaBudget`'s own statement (`youtubeQuotaBudgetStatement`,
  same SQL and parameters) and a candidate pool (each platform's top `batch` due
  links with `platform_rank`, `platform_due` and the all-platform `due_total`; an
  empty due set answers one all-NULL anchor row, so a missing result fails the
  tick). `pickPollCandidates` applies the pacer's YouTube limit locally and equals
  `selectPollCandidates` exactly; it refuses a malformed or incomplete pool,
  including one that lost a whole platform. The store primes the shared quota
  cache with the batch's send time, only for a current-day sample, so the pacer's
  snapshot is a cache hit. Send times do not order database snapshots, so once
  primed a sample replaces the cache only if it was sent after the cache's last
  acknowledgement (both taken from one in-process sequence, never the wall clock;
  the prelude takes its mark just before the batch is sent); an overlapping sample keeps the higher count of each field, and
  a read for an ended quota day leaves the cache alone. A reordered sample never
  lowers a balance already seen; a later one still replaces it. An unknown receipt fails the tick and primes
  nothing. The PostgreSQL loop keeps its separate drain, quota read and selection.
  The soak router forwards every request with `redirect: 'error'`.
- Paired external-live claims (R5) are not implemented. Since #1363 the YouTube and
  Twitch lanes are separate 30 s loops that fail and defer alone. Pairing would save
  at most 2,880 requests a day (about 86K a month), but one lane would lease the
  other's rows (3-minute lease, `last_attempt_at` stamped) up to one re-arm plus one
  100 s pass before that lane acts on them, and during a lane's 5-minute deferral
  its rows would be leased and stamped without a check.
- Staging soak command `tsukimi-worker d1-soak --minutes N` (1-360). Before Sentry,
  the backend or any adapter exists it refuses unless `WORKER_DATABASE_BACKEND=d1`
  and `D1_WORKER_URL` is exactly `https://staging.vspodex.app/api/internal/d1`, and
  refuses any provider key or secret, webhook, PostgreSQL URL, `SENTRY_DSN`,
  `INTERNAL_API_SECRET` or other `*_API_KEY`, `*_SECRET`, `*_TOKEN`, `*_DSN` name
  (names only in the message). It then routes every fetch: the exact D1 URL and the
  YouTube RSS feed reach the network, `www.googleapis.com/youtube/v3` is answered by a
  mirror built once from a bounded read-only export of staging D1, and everything
  else is refused and counted. The export holds every YouTube link; per link up to
  ten stored streams (live, scheduled, newest ended) for the uploads playlist; and,
  in keyset pages of 100 (at most 10,000), every stored live or scheduled YouTube
  stream, hidden or not and linked or not, because status frames and the
  stale-scheduled repair ask for those by id and read a missing id as gone. Rows
  hidden as `upstream_gone` (a status-frame withdrawal, a manually ended ghost live)
  are left out of both, as YouTube no longer lists or returns them: answered as
  public broadcasts, the strict apply's unhide rule brought them back, and neither
  the status probe (visible rows only) nor the repair ever asks for them. The
  mirror answers only stored provider times: `actualStartTime` only where
  `actual_start_at` is set (never for a scheduled row), `actualEndTime` only for an
  ended row with `actual_end_at`; no start or end is taken from another column. The
  adapter reads a video as ended only when it has an end, so the per-link pages
  also leave out every ended row with no `actual_end_at` (answered, it would read
  back as live, scheduled or no broadcast), and the mirror refuses one if given
  it. An ended row with an end and no start is kept: it reads back as ended with no
  start (evidence 0), so the strict apply keeps the stored row. An id
  the mirror does not hold (a new clip upload, a clip source) is left out of
  `videos.list`, as YouTube leaves out a deleted or private video; nothing is made
  up. Admissions still go to staging D1 before each mirrored call. It runs the poll
  loop with status frames, the clip sweep and the clip push and notification
  drains, at serve's intervals, then logs `d1-soak: summary` (meter per label and
  hour, router counts, release). It never runs the external-live lanes, whatever
  `EXTERNAL_LIVE_PAGES_ENABLED` says: the mirror holds no external account and
  Twitch is refused, so every claim would be written back as unavailable (20-minute
  backoff). Their cost is one claim batch per lane pass, measured locally
  (`external-live-queue-runtime`: one request per claim), so the soak report adds
  2 lanes x 2,880 passes a day plus per-claim costs to its projection.
  Running it against staging is a hosted step that needs the owner's approval and
  a Time Travel bookmark first.
- What the soak writes on staging D1 (the restore decision): poll stamps and leases
  on every link (`channel_platform_link`, Twitch links included, whose polls fail);
  one `app_ingest_operation` receipt per poll (kept 10 minutes, then pruned);
  pending WebSub events marked processed (`websub_event`); the YouTube ledger
  (`youtube_admission_day`, the status frame cursor, quota samples); `updated_at`
  backoff stamps on overdue scheduled streams, and the repair's quota-free sweep,
  which hides YouTube no-shows more than 7 days past their slot and Twitch schedule
  placeholders; clip rows from the real feeds (`clip_video`, `clip_video_talent`,
  `clip_channel` sweep stamps and language votes) and `clip_rss_fallback_budget`
  reservations for feeds that fail; `notification_outbox` rows that are stale or
  hidden settle as skipped (fresh ones stay pending: no webhook) and settled rows
  are pruned. Mirrored polls also write:
  - one `stream_viewer_snapshot` row per poll of a stored live stream with a viewer
    count. A live link polls every 30 s, so a frozen live stream gets up to about
    720 identical samples over 6 h: a flat, fake viewer history on staging.
  - `channel.media_refreshed_at` and `updated_at` on a channel's first metadata
    poll of each JST day, when it has an avatar or banner (the values stay).
  - stream rows, at most once each, only where the stored row is not what a real
    poll answering with that same stored state would store. Production's own polls
    keep the rows among YouTube's ten newest uploads in that state, but those
    uploads include non-stream videos, so the mirror's ten newest stored streams per
    link can reach older rows.
    Seen locally: an ended row whose `youtube_evidence` is still 0 (from before
    strict accounting began on Sep 25) takes the evidence its stored times imply,
    `title_observed_at`, `title_observed_hash` and `updated_at`, and those same
    stored times cut to milliseconds (only where both start and end are stored and
    the evidence lags; a row missing a time gets none); an ended row still holding a
    viewer count has it cleared; `has_archive` false becomes
    true, as on every YouTube poll (the recomputed `topic_slug` is assigned the same
    way). Expect such one-time fills on staging, at most ten rows per YouTube link,
    inside the apply request (no extra request). A second pass writes no stream or
    channel row.

  Mirrored polls change no stream's status, end nothing, hide or unhide nothing and
  make up no start or end while staging's YouTube control row is strict (`fast`,
  `fallback` or `maintenance`, as in production since Sep 25): evidence only rises
  to what the stored times already show, so a hidden `youtube_no_show` row with no
  stored start or no stored end stays hidden. The one exception: a hidden
  `youtube_no_show` row whose stored times already prove it played (ended with a
  start and an end, seen locally; by the same rule, live with a start) is unhidden
  with that evidence, as a real poll or status frame does on observing those times.
  The export does not leave such rows out. In `legacy` mode the apply's
  orphan step would also end a stored live row that a page leaves out, hidden
  `upstream_gone` ghost lives included, as a production legacy poll does.
  External-live state, chat, the classifier, Cursor and Auth are untouched.
- Known measurement bias (conservative): a clip upload first seen during the soak is
  stored from RSS alone (no duration, no classifier version, as when quota is
  short), so a real enrichment redoes it later; its channel's next pass sends one
  more `videos.list` admission, finds no item, writes nothing and settles. A clip
  source missing from the stream table gets "no item" instead of production's
  remembered "not on roster" answer, so that channel's settled record lives 2 h
  instead of 24 h. Both lower the skip share of acceptance point 4 and raise the
  request count, never the reverse.

New suites: `poll-tick-prelude.test.mjs` (a seeded property over 12 seeds, batches
1/3/8/20 and YouTube limits 0-8; drain effects; the quota statement's SQL,
parameters and decoding, including denied counters; a lost acknowledgement after
one call primes nothing) and `d1-soak-mirror.test.mjs` (the export's bounds and
paging, with hidden `upstream_gone` rows and ended rows with no end left out and an
ended row with an end and no start kept; every link polled through the router, the
real adapter and the native apply ends and unhides nothing, leaves ended rows missing
a time (a pre-strict hidden no-show and a moderator hide with no start, a visible row
with no end, a hidden no-show with neither) exactly as stored and, diffing
every table, writes only the poll writes listed above: stream rows only where stored
evidence lags, once, and a second pass writes no stream or channel row; real
admissions and nothing refused; a status frame observes every visible linked stream
and the legacy-mode stale repair hides nothing, past the per-link cap, for a hidden no-show and for a
channel with no YouTube link; one clip sweep over a feed stores the RSS title with
no duration or classifier version, keeps a stale row's evidence, and the channel
settles on the next pass and is skipped on the third). New cases: `remote-runtime` (onDispatch), `poll-loop-runtime` (an empty
tick is 1 request; a polling tick 1 + claim + admissions + apply), `worker-root`
(the poll lane at `openTick`, `/monitor` `d1Transport`).

```sh
for f in remote-runtime poll-tick-prelude d1-soak-mirror poll-loop-runtime poll-runtime poll-early-retry worker-inbox youtube-quota external-live-queue-runtime worker-root; do
  env -u NODE_TEST_CONTEXT node --import ./scripts/d1-migration/d1-limits-preload.mjs --test-concurrency=1 --test scripts/d1-migration/$f.test.mjs
done
```

Quota impact: 0 hosted calls or deployments for the tests. After the cutover the
prelude turns a tick's drain, quota read and selection (2-3 requests) into 1, about
5,760 fewer Worker requests a day at 2,880 ticks; the meter adds no request. The soak
is a separate, approved hosted step (plan section 6C: about 35K staging Worker
requests, 0 YouTube units).

# September 23 reliability repair

The September 16–22 audit found repeated incidents after notification-cache
eviction, ineffective collaborator changes, and a scheduled prompt whose helper
pin differed from the installed runtime. This change repairs those bounded
decisions and the release checks; it does not establish that cloud playback can
pass YouTube's bot check.

## Quota impact assessed before implementation

- Classification: bounded recurring prompt/read changes plus one-time validation
  and deployment. No new schedule, service, provider request, retry or DB role.
- Meters: existing Grok/Cursor input, GitHub reads/writes, Supabase result bytes;
  existing CI and one required staging deployment/browser smoke.
- Existing limits: 18 Grok slots/day; eight Cursor sweeps and at most 24 batch
  hooks/day. GitHub remains three ordinary reads, two extra keeper reads, one
  2,048-byte comment/run and one 3,072-byte changed body/keeper run. Reverse
  discovery remains 20 cached lookups/Pacific day; playback remains one session.
- Delta: lossless incident encoding shares the same 3,072-byte body, increasing
  retained subjects from six to twelve without larger hosted GitHub responses.
  Up to six temporary resolution guards share that same byte ceiling; they
  preserve acknowledged out-of-order transitions, not additional DB subjects.
  Reconciliation projects at most twelve retained IDs into the existing SQL
  snapshot: <=4 KiB/run × 18 = <=72 KiB/day additional result bytes, zero extra
  query round trips. Read-before-write effective-state checks reuse existing
  scoped collaborator/identity rows. No provider traffic is added.
- The frozen source adds less than 200 KiB per repository clone/build; the two
  existing environments add less than 400 KiB per rebuild pair. The build
  cadence is unchanged; even 24 pairs/day would add less than 9.4 MiB/day of
  source transfer. Installation copies local bytes and makes no service calls.
- Fixed prompt input, including the immutable-bundle bootstrap, grows by less
  than 10 KiB per Cursor run and 9 KiB per Grok run:
  (8 sweeps + at most 24 hooks) × 10 + 18 × 9 = at most 482 KiB/day
  at the existing maximum cadence, before provider tokenization or
  caching. Helper work is local; this is not a claim of zero model cost.
- Headroom: current-cycle Supabase grace was owner-authorized September 22;
  future-cycle egress remains constrained. No assumption of unused paid capacity.
- Guard/measurement: local retention, overflow, timestamp and byte-bound tests;
  generated helper/prompt hash checks; finite installed readback and observation
  of ordinary runs. No synthetic production sweep, replay or provider canary.

## Acceptance

Retain every unresolved incident or stop explicitly at capacity; never silently
discard one and label its unchanged condition new. Freshly verified resolutions
release capacity, while missing rows and elapsed time alone cannot resolve an
incident. Historical expired Twitch rows do not by themselves warrant a user
alert. Keep current user-facing availability checks independent.
At capacity, typed fresh resolutions can use the existing one-comment budget;
only an actual posting acknowledgement may free retained capacity. The unread
tail's cursor is never skipped, and unresolved subjects are never silently lost.
Forward-folded resolutions remain as non-prunable resolution_guards until the
cursor consumes their real source comments. Both guard count and bytes are
reserved before publishing a recovery, and alert admission counts those bytes.
Recovery uses the same validated body, total, page, comments and anchor as normal
compaction, so already-read overflow subjects are included in its size check.
An acknowledged guard advances the ordering boundary even when an older identical
resolution is cached; observations newer than that boundary still take effect.
Unpostable resolutions cannot free notification capacity. The guards are scoped
to the source issue; normal state carry at day rotation must not transplant an
unreachable old-day cursor guard into the new issue.

Before a collaborator write/escalation, establish the effective identity and
visible result. Rejected identities are already filtered; same-identity aliases
collapse to one chip. Removing an actually wrong approved external remains a
capability gap, not permission to weaken the writer.

Install helper files and prompts as one pinned version, verify saved values and
the active runtime, and preserve schedules/models/connections. Git publication
alone is not runtime activation. A run's platform success badge cannot establish
review completion. Failed coverage must retain the actual blocker and recovery
owner; no autonomous batch replay is introduced.

## Runtime installation

1. Generate with `node scripts/automation-cursor-evidence.mjs`, then
   `node scripts/automation-cursor-batch.mjs`, then
   `node scripts/automation-review-runtime.mjs`. All three support `--check`.
   The last manifest covers the scheduled/batch prompts, Twitch SQL/Python and
   every evidence helper. Record its SHA-256 with the reviewed source commit.
2. Freeze the reviewed bundle into `docs/automations/grok-second-pass/releases/<runtime-manifest-SHA>/`
   using the installer's local copy/verification operation. The repository's
   `.cursor/environment.json` appends installation from this frozen source to
   its existing install command. Build provenance currently says Repository
   file, so editing the legacy dashboard command alone is not sufficient.
   The private batch mirror copies this installer and the bundle into a new
   `releases/<runtime-manifest-SHA>/` directory, and passes that directory as
   SOURCE_DIRECTORY. Leave the old root prompt/helpers intact until the new
   build is active and its saved bootstrap has been updated; in-flight old
   prompts must remain usable. Preserve the existing build command.
   This only copies <=11 files, each <=128 KiB, locally; it adds no provider calls.
   A wrong manifest/source fails the build. Never silently activate mixed files.
3. Verify the active build's installer receipt before saving the dashboard
   prompts. Generate each bootstrap with
   `node scripts/automation-review-runtime.mjs --bootstrap <runtime-manifest-SHA> SWEEP`
   (or `BATCH-LIVE`). Point each saved bootstrap at that content-addressed directory,
   verify runtime-manifest.json against the exact recorded SHA and every file
   against its manifest entry, then read the matching SWEEP.md/BATCH-LIVE.md
   below its separator. All helper/SQL paths resolve within that bundle. A
   repository checkout update must not become an automatic instruction/helper
   update. No fallback to repository copies after a failed integrity check.
4. Install Grok's checker/tests and matching prompt from the same reviewed
   commit. Run its local tests, verify the submitted and saved instructions,
   preserve cron/models/connections, and verify ordinary-run usage. Do not launch
   a sweep or synthetic hook for installation.
5. Record all nine Cursor saved prompt hashes, active builds and bundle hashes.
   Observe the next relevant ordinary run for actual helper use, honest coverage,
   effective-state decisions and retained/closed incidents. A source merge or
   installer receipt alone does not establish end-to-end agent behavior.

The immutable directory survives a later run's repository checkout. The frozen
source also survives changes to the editable prompt sources, so a later ordinary
build can still install the version used by saved prompts. Preserve every
currently installed version until all matching prompts and in-flight runs have
retired it. A missing/corrupt frozen source fails the build, leaving the prior
active build; a deliberate runtime release updates the bundle and saved pins
together. Do not use an old Grok keeper over a body with
incident_history: it would not understand that field. Preserve the ledger and
use a compatible forward fix or keep sharing disabled while repairing it.

Cursor documents that builds preserve disk state, that failed builds leave the
last successful build active, and that a later source checkout can differ from
the build's recorded commit: [Cloud Agent Builds](https://cursor.com/docs/cloud-agent/builds).

# ChatGPT cloud reviewer migration

The migration targets reviews and schedules in private **ChatGPT Work cloud**
tasks, using a typed HTTPS gateway on the existing Render worker.
Restricted PostgreSQL credentials remain on Render. The current
[native MCP Events candidate](NATIVE-MCP.md) provides the planned half-hour
invocation through connected tools; the static HTTPS setup below is retained
transport context. Managed Auth installation and actual cloud acceptance
remain unresolved. This patch does not enable
a schedule or change production transport. Actual acceptance is recorded in
[CLOUD-VALIDATION.md](CLOUD-VALIDATION.md); activation remains incomplete.

## Work preserved

| Runner | Saved cadence | Render-side database identity | Scope |
| --- | --- | --- | --- |
| Full sweep |09/12/15/18/20/21/22/23:00 Asia/Tokyo; eight/day |`grok_second_pass`| Complete visible live/scheduled scope including future schedules and narrow time-based debt. |
| Batch pickup |Every30 minutes;48 opportunities/day|`cursor_batch_reviewer`| One ready go-live group per invocation; unavailable ends quietly. |

The eight slots came from the current Cursor dashboard. The30-minute routine
is a lightweight pickup. Separate Grok Bot sweeps and daily-log keeper retain
existing ownership and cadence. Preserve logical shared owner cursor-scheduled,
all visual evidence/coverage, editorial autonomy, participant names, short
conditional corrections, audit JSON, exact timestamps and honest false finish.

These are the required migration cadences, not installed cloud schedules. On
2026-10-05 the actual default Work chat's advertised automation contract capped
execution at hourly; the inspected web Custom frequency menu also had Hourly
as its minimum, and the chat menu exposed no schedule control. No test schedule
was created. The general [scheduled-task documentation](https://learn.chatgpt.com/docs/automations)
describes minute-based schedules inside chats, but does not establish that
capability in this executor. Do not attempt an unsupported recurrence or combine
offset hourly tasks to bypass its stated limit. A supported30-minute invocation
and ordinary unattended run remain activation gates.

The official [Workspace Agent trigger API](https://learn.chatgpt.com/workspace-agents/trigger-runs)
could let the existing Render daemon trigger a published agent in an eligible
managed workspace. It does not target this arbitrary Work chat. Published
[availability](https://openai.com/business/workspace-agents/) lists Business,
Enterprise, Edu and Teachers, not personal Pro; no usable Pro API entitlement
was verified. A workspace/access-token change, new paid allowance or recurring
trigger is not part of this inert patch. Browser/source/authentication support
and bounded usage would need actual acceptance before using that route.

The unchanged eleven-file v1 pin is
`d4e84053c8351577683329a4ad0fa886b31bf00e4567ef9aafc442f8ab7758e8`.
The active twelve-file HTTPS runtime is separately frozen at
`9c0eabb4003a0224af21a7f7f2f64865709638b3461c2e0d1d1c001a8a252279`.
[Transport parity](../postgres/TRANSPORT-PARITY.md) records the named replacements;
[the HTTPS driver](../../../../scripts/automation-chatgpt-review-https.mjs)
installs/verifies all files before tools or networking. It invokes only the
installed pinned client, capabilities once and one initial scope/claim.
Do not schedule the retained raw SQL driver. The inspected custom Codex Cloud
executor had no supported public database route; the Work target likewise uses
only the reviewed HTTPS transport, with actual access still to be qualified.

[Migration0119](../../../../packages/db/migrations/0119_chatgpt_review_pull.sql)
adds opt-in pull pickup while preserving current queue configuration. It keeps
90-second grouping,64 IDs, two rounds,24 claims/UTCday, the fixed30-minute lease
starting at actual claim and bounded seven-day retention. In pull mode the
old dispatcher sends no HTTP, but its recurring SQL stops only when the Render
drain flag is disabled and verified live.

[Migration0120](../../../../packages/db/migrations/0120_chatgpt_review_gateway_budget.sql)
adds private durable role-bound admission, fixed run deadlines and byte budgets.
The gateway is inert by default. Explicit REVIEW_POSTGRES_WRITES and both
complete restricted credential/token pairs are required. Every transaction
proves actual current_user/session_user; no raw query, worker credential
fallback, role switch, D1 migration or additional Render service exists.

## Environment and acceptance contract

Use separate private, role-isolated Work cloud execution contexts, each with
only its mode's HTTPS URL/token. Actual secure token provisioning, isolation and
scheduled retention remain acceptance gates; no production secret-storage
mechanism is asserted. Do not put both tokens or raw database/service credentials
in an executor. The new default Work task has no selected project or custom
repository environment: it does not automatically mount the repository or
inherit the earlier Codex setup's files, installed tools or credentials.
Transfer the reviewed bootstrap and complete pinned runtime through supported
task attachments, preserving paths and validating trusted source/file hashes
before execution; see [the payload contract](CLOUD-PROMPTS.md#driver-and-environment-contract).
Preserve proxy/certificate validation and the pinned evidence helpers. Node
>=22.14, Python3 and the entire twelve-file bundle remain mandatory. The default
`--runtime strict` profile requires the exact `google-chrome-stable` command;
explicit `--runtime native-work` probes it once with the same bound and may
report a sanitized packaged-frame command unavailable reason without stopping
startup. `runtime_profile` and `packaged_frame` record the actual result;
`playback_verified` is always false. Neither profile establishes native browser
availability, and a version does not prove sandboxed playback. Routine runs
install no packages. When live YouTube participation is visually unresolved,
the native profile still requires the original same-bundle frame helper attempt
once with the original UUID, retaining its actual failure receipt. Missing
Chrome alone never justifies not_applicable or another browser/frame attempt;
independent evidence and all complete/false-finish gates remain unchanged.
Actual thumbnail view_image is mandatory; honest browser_unavailable obeys the
unchanged evidence rules and cannot substitute for thumbnail inspection.
The owner authorized the public form on `https://youtube-thumbnail-grabber.com/`
for required YouTube thumbnails, using native Cloud Browser when actually
exposed. The trusted driver overlay permits one public-ID form submission, then
one deterministic canonical `img.youtube.com` HQ image navigation and whole
viewport capture despite the frozen blanket form/download rule; immutable
bundles and pins remain unchanged. Follow the action/artifact limits, provenance
and pixel-inspection contract in
[CLOUD-PROMPTS.md](CLOUD-PROMPTS.md#authorized-thumbnail-acquisition).
The earlier custom **Codex Cloud** environment lacks computer/browser use by
[documented limitation](https://learn.chatgpt.com/docs/environments/cloud-environments#current-limitations);
its shell thumbnail CONNECT403 remains unresolved, and the site's fallback API
returned JSON. A distinct default Work cloud pilot subsequently retained and
visually inspected a complete historical fixture's HQ thumbnail. That finite
success does not establish current-stream coverage, role access, cadence or
production acceptance. A later credential-free transfer verified the twelve-file
runtime, Node/Python and honest frozen coverage behavior; Chrome was absent.
The native profile passed credential-free execution at exact head
`6b739782eba93efb575d99ba7a126b7c8643033a` in that Work task; the new MCP bridge
and event source transfer still need their own actual cloud qualification.
Neither thumbnail route supplies playback
frames. [CLOUD-VALIDATION.md](CLOUD-VALIDATION.md) records both outcomes.

[CLOUD-PROMPTS.md](CLOUD-PROMPTS.md) contains exact startup, private receipt
chunking and saved schedule prompts. Read all scope and policy bytes; never
rerun a claim to recover a truncated preview. Verify effective GitHub access to
the existing authorized daily issue, bounded handoff/notifications, saved
model/timezone and actual scheduled task/payload/credential retention. Secret
presence, attachment or an earlier Codex environment publication proves none
of these.

Local acceptance uses owned disposable PostgreSQL TLS/SCRAM roles and an HTTPS
CONNECT fixture: all named operations, conditional corrections/readback,
identity aliases/slots, events, six-digit CAS, audits, rollback, role/owner/lease
rejections, bounded SQL bytes, accounting/concurrency and uncertain output.
Retain the tested head, commands, assertions and logs. Hosted staging still
requires real browser journeys and core navigation after exact-head Pro review.

The verified inert code can be released before the real gateway pilot, because
that endpoint needs deployment to exist. Production credentials/modes/schedules
remain inactive until separate cloud role/image/access/pilot gates pass. Never
waive review, staging, release-lock or ordinary scheduled acceptance gates to
resolve this deployment dependency.

## Production cutover

Keep all replacement schedules disabled until the local trial, cloud access,
payload/credential-retention and release gates pass. Record the existing Cursor schedules,
saved prompts, environment identities, queue mode/counters/trigger inventory,
Render flag and deployment before changing them. Never dump
`cursor_review.config`: it contains the retained webhook credential.

1. Complete the verified staging-to-main release under
   `scripts/release/prod-release-lock.mjs`, using the current AGENTS.md release
   gates. Apply 0119 and 0120 manually before enabling gateway access;
   deployment does not run SQL. Its presence is not transport activation.
   Reconcile live web/worker commits before deciding which components need
   deployment. Confirm staged and production browser results and record the
   lock token, merge, Worker version and any Render deployment.
2. Disable the retired eight Cursor schedules and both relevant webhook
   automations. Inspect known in-flight deliveries and executions; establish
   that they reached terminal state before invalidating owners. A quota block
   or an expired lease alone is not proof that a process has stopped. Leave
   replacement schedules disabled during this transition.
3. Stop the old 30-second drain with
   `CURSOR_REVIEW_BATCH_ENABLED=false` on the existing Render worker. Inspect
   the environment-update result: it can trigger a deployment even when
   auto-deploy is off. Do not trigger a duplicate. Follow the release lock and
   commit/live `/monitor` checks for any resulting deployment. Capture can
   continue to record signals while delivery is stopped.
4. Inspect bounded active-batch and uncovered-group IDs. Run
   [pull-mode.sql](../pull-mode.sql) through an authenticated operator `psql`
   session. Its default requires no active ownership or unblocked uncovered
   groups. If backlog exists, explicitly inspect and reconcile its exact IDs
   and record why every earlier reviewer/delivery is stopped. Supply only
   those IDs, a meaningful reason and `confirmed_stopped:true` through the
   script's `reconcile` parameter. A changed inventory aborts the whole
   transaction; never reset counters, silently archive debt, loosen the
   comparison or replay uncertain work.
5. Read back `mode=pull`, daily cap/counters and the four trigger states:
   both legacy notification triggers disabled, both queue capture triggers
   enabled. Confirm an old drain sends zero HTTP in pull mode if one remains
   in flight. Verify the worker flag is false. The cutover script does not
   itself create schedules, stop processes or configure Render.
6. Enable only the reviewed cloud batch schedule and eight saved sweep slots,
   after each role's HTTPS pilot and image inspection pass.
   Observe one ordinary clock-triggered pickup and one ordinary full sweep in
   their intended Work cloud contexts. Record scope, exact role, actual image
   inspection, corrections/readback, finish request and DB acknowledgment,
   queue counters, calls/bytes and any incomplete work. If no warranted
   production correction exists, say so; the synthetic correction proves the
   write path, not an invented production mutation.
7. Keep receipts and inspect the next normal run only when needed to resolve
   an observed limitation. No catch-up sweeps, extra canaries, idle posts or
   passive polling loop. Mark production accepted only after these ordinary
   scheduled outcomes and the hosted user-visible readback are verified.

At a 30-minute pickup cadence, an eligible group may wait nearly 30 minutes,
plus cloud startup and execution. Downtime can extend that delay. This replaces
the previous approximately two-minute collection/dispatch path with a slower,
bounded pickup; the fresh lease avoids spending ownership during that wait.
Record measured latency instead of claiming an end-to-end guarantee.

## Pause and rollback

Pause the replacement schedules first and inspect the known active executions.
Stop or let them finish, retaining exact claim/finish receipts. For an immediate
batch stop, an operator transaction must invalidate the inspected running
batches, retain their groups as blocked debt, disable both capture triggers
and keep both legacy notification triggers disabled before setting mode to
`disabled`. Preserve counters, credentials, failed batches and diagnostic
history; never delete rows merely to make reactivation succeed. Record exact
affected IDs and stopped-process evidence, with the same bounded locking and
inventory checks as cutover. Keep the Render drain flag false.

**Do not use `batch-mode.sql -v mode=disabled` for this migration's rollback.**
That historical Cursor rollback restores legacy notification triggers and can
send work to the exhausted provider. Leaving a queue in `pull` mode while the
cloud schedule is paused is a safe short pause: signals remain bounded debt,
with no HTTP dispatch. Do not assume changing only mode revokes a live owner;
ownership is enforced by the running batch and lease.

Returning to Cursor is a separate explicit transport restoration. First prove
quota availability, saved runtime/access and no concurrent cloud executions;
inspect backlog and approve the intended existing endpoint. Then use the
reviewed Cursor activation path, with its budget and owner gates. Never enable
both transports or replay old payloads. Re-enabling cloud likewise requires
inspection of retained debt and exact stopped-process evidence.

## Quota impact

- Meters: Supabase queries/egress/connections, existing Render bandwidth/builds,
  Cloudflare release/KV/cold caches, shared ChatGPT/native-browser traffic and
  existing research.
- Expected delta:112 quiet-day startup HTTP operations. Restricted-role fixture
  measurement yields1,856 client SQL statements/day before unchanged review
  work, versus2,880 old drain SELECTs only after live retirement is verified.
  Scheduled scopes remain traffic-dependent. Successful gateway HTTP responses
  cap at12MiB/day plus bounded errors; this is not a Supabase egress ceiling.
  At most two restricted persistent connections.
  No new service, provider allowance or savings claim from model labels.
- Thumbnail acquisition: replaces the required image work, with no additional
  database, provider API or cadence allowance. One homepage/session/run, at
  most64 public-ID submissions including failures and four browser actions/ID;
  at most2MiB/image and64MiB retained artifacts/run. Artifact limits do not cap
  automatic browser network traffic or fall under gateway byte accounting.
  The only post-form image navigation is the same ID's canonical
  `https://img.youtube.com/vi/<ID>/hqdefault.jpg`. No automatic fallback API,
  quality ladder, arbitrary host, downloads, retries or extra runs. The historical
  finite Work browser pilot passed; activation still requires actual scoped
  evidence and specific network/quota accounting.
- Guard/measurement:0120 durable run/request/byte/deadline limits, bounded SQL
  scopes/projections, no retry, finite exact-head cloud pilot and current meter
  checks. [HTTPS-QUOTA.md](HTTPS-QUOTA.md) records arithmetic and pending headroom.

Supabase/Render historical quota observations are dated. Do not assume credit,
current allowance or headroom. Record actual pilot counters/bytes, worker drain
retirement and traffic-dependent release cache burst before activation.

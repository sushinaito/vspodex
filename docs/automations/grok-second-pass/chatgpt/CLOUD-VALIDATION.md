# Cloud reviewer migration verification receipt

The current [native MCP Events candidate](NATIVE-MCP.md) has local composed
PostgreSQL, revocation, outbox, quota and runtime evidence in
`output/mcp-events-feasibility-20261005/`. The managed Auth installation design
has a passing 40-case non-superuser local fixture and bounded live metadata
preflight. Live installation and actual cloud source/consent/event/reviewer
acceptance remain unverified; no
native routes, migrations, credentials, subscription or recurring work are live.

Status: implementation and cloud acceptance in progress; **production activation
and recurring reviewer acceptance are not established**. Update this receipt from observed outcomes,
including tested commits and supporting artifacts. Configuration readback and
an agent's completion message are not enough to mark a gate passed.

The target is now default **ChatGPT Work cloud**, with no selected project or
custom repository environment. The earlier setup/task diagnostics below ran
in **Codex Cloud** and remain historical evidence. OpenAI's
[Codex Cloud limitations](https://learn.chatgpt.com/docs/environments/cloud-environments#current-limitations)
exclude computer/browser use; actual Work cloud is a distinct supported browser
path. That distinction explains the missing Codex native browser, not its
unresolved shell CONNECT403. The finite Work historical-image pilot passed;
credential-free runtime transfer and frozen coverage diagnostics subsequently
passed. Actual native-profile execution, role/credential, scheduled retention,
current-stream coverage, playback and release gates remain incomplete.

## Source and local regression evidence

- Isolated branch: `codex/chatgpt-reviewer-migration`.
- Worktree base: `e2395d39ee10b5ed9d6bfe6ee2f723b8bfbeefe1` (staging
  PR #1392). Fetched production merge
  `9c893035bd09f7b5f44dfa2b257f817ad28abeb1` (PR #1393) has the same tree
  `2193daff6519c6f2bea5650128fa2023f576d8bc`. Tests initially used uncommitted
  migration changes; record the final reviewed head after committing.
- PostgreSQL suite: 11 passed, zero failed/skipped, 4.28 seconds on October 4,
  2026. Tests/failure modes were written first: the red run had ten failures
  and one expected rejection before implementation.
- SQL evidence and exact tested file hashes:
  [PULL-LOCAL-VALIDATION.md](../production/PULL-LOCAL-VALIDATION.md).
  TAP: `output/automation-cloud-review-pull/sql-regression.tap`.
- Command: `node --test scripts/ops/chatgpt-review-pull.postgres.integration.mjs`.
  Synthetic loopback PostgreSQL, eight concurrent callers and a real restricted
  login; no application env, provider endpoint or hosted database. The runner
  removes its temporary cluster. Scope: queue/cutover/ownership/limits and
  unchanged old transport behavior, not actual cloud scheduling or vision.
- Driver and existing runtime regressions: independently rerun by the parent
  agent with 18/18 passing on the uncommitted patch using
  `node --test scripts/automation-chatgpt-review.test.mjs scripts/automation-review-runtime.test.mjs`.
- Full default script suite: `node scripts/ci/test-scripts.mjs`, 409 passed,
  zero failed/skipped, 38.47 seconds. Initial attempts lacked current workspace
  dependencies; `pnpm install --frozen-lockfile --offline` reused all 863 cached
  packages, changed no lockfile and resolved those module-load failures.
  No typed runtime code or UI code changed in that initial raw-driver revision;
  the subsequent HTTPS implementation changes worker runtime code.
- Repeatable local suite summary and source/log SHA-256 values:
  `output/automation-cloud-review-pull/local-suite-summary.json`. Final commit
  and review heads are recorded with the PR/release evidence rather than inferred
  from these precommit file hashes.
- Immutable PostgreSQL runtime: all 11 manifest files matched pin
  `d4e84053c8351577683329a4ad0fa886b31bf00e4567ef9aafc442f8ab7758e8`
  in the actual cloud setup diagnostic. Frozen files were not modified by this
  migration. Repository bytes matching a manifest do not prove the runtime is
  installed or used by an ordinary scheduled review.

## Historical Codex Cloud setup diagnostic, October 4, 2026

The finite read-only diagnostic ran in unpublished **Edit tsukimi-next** setup
conversation `01a10725-ca63-7499-9a27-09e828ccd021`, host `durable`:
`https://chatgpt.com/local/01a10725-ca63-7499-9a27-09e828ccd021?hostId=local`.
The local-looking URL does not change the observed cloud executor identity.

| Observation | Evidence / implication |
| --- | --- |
| Executor | Linux x86_64, Node 24.19.0, Python 3.12.14; `/workspace` checkout. |
| Environment | Connected/running cloud provider, spec revision 4; draft revision 1 remained unpublished. |
| `psql` | Executable at `/workspace/.local/pg-debian/usr/lib/postgresql/17/bin/psql`, absent from PATH. |
| Chrome | `google-chrome-stable` not found on PATH or in the bounded filesystem inspection. Capture helper prerequisite failed. |
| Frozen bundle | All 11 manifest file hashes matched; no installed home runtime was established. |
| Credentials | Presence checks for `DATABASE_URL` and Twitch credentials were false; no values were requested or displayed. |
| Scheduling | No scheduler/heartbeat capability exposed in this setup conversation. This is not proof about an ordinary published cloud task. |
| Isolation | One existing attached development environment inspected; two role-isolated reviewer environments not established. |

The diagnostic performed no hosted SQL, provider research, product mutation,
queue claim/finish, notification, schedule activation, package installation or
environment publication. It proves a real cloud shell and repository integrity,
while identifying missing tools, credentials and acceptance evidence.

Further UI inspection found Codex Cloud with a Choose environment control and
the already-authorized GitHub repository `sushinaito/vspodex`. A new,
unpublished setup conversation
`01a1072c-0c85-7743-a6f4-f5fd97d31031` (host `durable`) was created for minimal
runtime preparation. Default onboarding was interrupted before tools; an initial
UI follow-up reported `Unable to determine project root`. A constrained MCP
follow-up was accepted and completed in 289.8 seconds. The root renamed the
draft `vspodex-review-scheduled` and verified the UI privacy control as
`Only me`. Its isolated runtime installed psql 17.11 and official Google Chrome
Stable 154 using signed package metadata, outside the repository. All 11 frozen
files verified and the checkout remained unchanged. The default Chrome
sandbox/CDP-pipe test failed with SIGABRT and exit 1: the official sandbox
helper required root-owned mode 4755 metadata absent from the extracted package.
No no-sandbox wrapper or frozen-file modification was added. Normal official sandbox installation could not be completed: the actual runtime maps only UID/GID 1000, has no sudo, and refuses root ownership. The helper bytes match the signed official package; secure Chrome capture remains unavailable. Preserve honest `capture_unavailable` outcomes and the frozen bounded fallback policy. Do not add sandbox bypasses or relabel thumbnails as playback frames.

The minimal environment was subsequently published privately, with no environment variables or network secrets. Its first ordinary launch failed before a task could execute because the saved repository mount path was empty. A supported draft edit set the discovered mount to `tsukimi-next` and pinned its existing main checkout to `9c893035bd09f7b5f44dfa2b257f817ad28abeb1`; root verified and republished. The ordinary launcher then worked. This baseline commit does not contain the new pull driver.

Ordinary cloud acceptance chat:
`https://chatgpt.com/local/01a10742-164a-769f-b78b-8675260a0009`
(host `durable`), instance `ccarenv_26e9332603748191ae1d9e7a83f59aaf`.
The repository mount is read-only; private receipts live outside it in
`/workspace/work/vspodex-acceptance/`. Node 24.19.0, Python 3.12.14, psql 17.11,
Chrome 154.0.8037.97 and all 11 frozen files were verified in that actual executor.
Database and Twitch credential presence checks remained false.

Native Automations and `view_image` are exposed in the ordinary task, although
they were absent during onboarding. A one-shot native callback delivered in the
same cloud chat and instance, independently of root interaction. It verified the
private UUID marker, its hash and executor identity. Requested execution was
23:23:11 JST; native readback execution was 23:25:31.589 JST, **140.589 seconds
late**. Receipt: `clock-callback-receipt.json`. Timer
`6ac2609b25308191a8a28782cbc3c960` is confirmed disabled. The earlier timer
`6ac25f7b54f081918015cd519d97399f` is also disabled; it demonstrated retention
but its early delivery was not used for clock acceptance. This proves one
actual cloud continuation, not the final recurring cadence, role or driver.

Network evidence is separate. The default command sandbox blocked access to
the configured `http://proxy:8080`; supported per-command network permission
reached it. A bounded thumbnail GET then returned CONNECT 403 with zero bytes.
Root inspected the saved environment UI: Internet On, **Package managers**
preset, no additional domains. A narrow draft change adds only public
`i.ytimg.com`; its actual image acceptance remains pending. Do not infer raw
PostgreSQL TCP/TLS reachability from HTTPS or an Internet On control. The
ordinary task exposes no raw TCP grant tool, and its read-only TCP grant list
was empty. No database connection, credential placement or production mutation
has occurred.

## Pro review and follow-up regression evidence

Round 1 reviewed PR #1395 head `c849f616d8f8df4939039720b4e0deb37d2426ed`
in actual ChatGPT conversation **Review PR 1395**,
`https://chatgpt.com/c/6ac25b7a-0b9c-83ee-9cf4-f5f61c474e92`.
Root verified Latest + Pro in the exact conversation before submission and
provided the complete diff, unchanged SQL/runtime context, requirements and
validation/quota assessment. The completed review found five valid defects:

1. Sample UTC budget day and lease together after lock waits and candidate checks.
2. Reject extra reviewer delivery/capture triggers and changed definitions at cutover.
3. Reject fixture URL overrides and strip inherited libpq settings before spawning psql.
4. Require a string batch UUID rather than accepting array coercion.
5. Remove URL brackets from IPv6 literals passed through discrete libpq fields.

All five were fixed with failing regressions first. Parent independently reran
**16/16 PostgreSQL** cases (6.006 seconds) and **20/20 driver/runtime** cases
(0.768 seconds), zero failures/skips. The midnight test holds an actual config
row lock, advances only a loopback fixture clock while pickup demonstrably waits,
and verifies the single reservation day, lease and daily cap. Replaying that test
against the original c849 migration fails. No production clock seam was added.
Exact red/green evidence and file hashes are under
`output/automation-cloud-review-pull/round1-sql/` and
`output/automation-cloud-review-pull/pr1395-driver-round1-c849f616/`.
The later review and transport expansion are recorded below; final HTTPS head
requires its own clean exact-head reviews.

Hosted CI for c849 passed runtime verification, typecheck, lint, workspace and
script tests, and web/worker builds. Its ten-minute job limit canceled the final
PostgreSQL integration step; do not report full hosted CI success. Equivalent
remaining PostgreSQL suites completed locally: **741 test executions passed**
across six suites, with the three baseline optional skips exercised successfully
in the mandatory post-0118 suite. Receipt:
`output/automation-cloud-review-pull/pr1395-postgres-local-c849f616/RESULTS.md`.
The final head must retain its own checks and review evidence.

## HTTPS expansion and historical Codex Cloud diagnostics, October4–5

Round2 reviewed exact60d2c8ee4be6d9cad58d686aa865a1ba9497e385 in the same
actual ChatGPT conversation, Latest+Pro5/5 verified before submission
(`ui/round2-pro-before-submit.jpg`). It confirmed all five fixes and found one
valid output failure: successful claim stdout could fail after commit and lose
its owner. Tests were written first, then the driver was fixed to await bounded
output and preserve unknown outcome/owner. A native broken pipe reproduces
exit1/unhandledEPIPE on60d2 and exit3/retainedowner on the fix, with exactly one
synthetic claim and no retry/finish. Evidence:
`output/automation-cloud-review-pull/receipt-output-native/results.json`.
Follow-up heartbeat check-pr1395-chatgpt-review is paused after round completion;
reset it20minutes after the next exact-head submission.

Direct public PostgreSQL is unavailable through the selected executor's
supported cloud network: no VPN/private TCP destination grants, and HTTPS
allowed domains cannot grant public database ports. The user's all-cloud
choice selects the existing Render HTTPS gateway. No direct database secret
was placed in cloud. New private role-specific HTTPS tokens remain unconfigured.
Frozen v1 is unchanged; new HTTPS pin is
9c0eabb4003a0224af21a7f7f2f64865709638b3461c2e0d1d1c001a8a252279.
Gateway/client/driver and0120 tests precede implementations. Later exact-head
checks/reviews are recorded below; these initial outcomes do not validate a
subsequent source revision.

A fresh ordinary cloud task01a10767-c966-700d-bea2-247c95989036 inherited the
published i.ytimg.com allowance and the exact original main checkout. Initial
revision2/2 HTTP state was unknown; its single GET failed curl56/HTTP000/0bytes
and failed to retain stderr. Read-only diagnosis recovered actual command
permission with_additional_permissions/network.enabled=true and later enforced
revision4/4. A distinct changed-state acceptance at enforced/current5/5, with
the destination actually listed, again returned **proxy CONNECT403**, zero
bytes and no image inspection. No further image request was made. Retained
second receipt/stderr: `/workspace/work/thumbnail-enforced-2wk97nhb/`.
Source version: cf1c9c7e-9ee0-4a96-ba85-f37d0f3b2c99~cecfgver_6ac263a4c3f481918500012a14683c39.
This is a pre-origin-HTTPS proxy denial; the denying policy layer is not established.
Do not label it a YouTube404, TLS failure, missing command grant or completed
visual review. A fresh read-only account UI check at2026-10-04T16:06Z shows
Settings→Data controls→Work network access already enabled (switch value1).
Evidence: `ui/work-network-access-enabled-20261004T1606Z.png` under the same
output directory. No setting was toggled and no applicable enterprise policy
was established. OpenAI's [Work network documentation](https://learn.chatgpt.com/docs/enterprise/chatgpt-work-overview#network-access-and-external-destinations)
describes this control separately from Codex environment domains. Both saved
controls now being verified does not explain the effective proxy denial. Stop
further shell image attempts in that Codex runtime until a supported
policy/provider state actually changes; no
reset, relay or network-security workaround is authorized by this diagnosis.

Subsequently, the owner authorized `https://youtube-thumbnail-grabber.com/`
for required public YouTube thumbnail acquisition. The site's documented
download fallback is
`https://app.youtube-thumbnail-grabber.com/api/downloadThumbnail?id=<11char public video ID>&quality=HQ`.
A normal5s bounded cloud GET at2026-10-05T01:47:08Z returned HTTP200,
`application/json`,29 bytes: a whitespace-formatted `{"Hi":"😉 👀 😎"}` greeting.
SHA256: `6a23d5d852ed4f36c911478e546a6ac55ce7d81045eda99b1c845c496867d882`.
One bounded local diagnostic reproduced the identical bytes. The setup snapshot
was `cf1c9c7e-9ee0-4a96-ba85-f37d0f3b2c99~cecfgver_6ac2ff663e68819184459be9d8c77a1e`,
current9/9 with the app host present but policy state unknown. This proves only
that this request returned JSON; it supplies no image or checked coverage.
Local headers/body are retained under
`output/automation-cloud-review-pull/youtube-thumbnail-site-workflow/`.

Native Cloud Browser was absent in that selected Codex Cloud executor:
zero native navigation, submission, capture, download or image inspection,
consistent with its documented limitation. Subsequent exact-host shell pilots
also failed: HQ `i3.ytimg.com` at03:18:01Z with current7/7 and enforcement unknown,
and SD `img.youtube.com` at03:31:44Z with current/enforced7/7 and the exact
startup rule. Both returned CONNECT403 before origin HTTP with zero bytes.
Exact task/turn/source-version/script/time/hash receipts are retained under
`output/automation-cloud-review-pull/thumbnail-resolution-20261005/`, including
`cloud-i3-failure.json`, `cloud-img-failure.json` and the sanitized
`cloud-proxy-diagnostic.md`. No missing supported `exec_command` network field
or particular denying policy was established. These are Codex shell failures,
not evidence that actual Work's separate hosted browser cannot obtain pixels.

The trusted driver overlay authorizes the site's public-ID form followed by
one deterministic canonical `img.youtube.com` HQ browser navigation and whole
viewport capture, not automatic fallback API, downloads or retries. The contract in
[CLOUD-PROMPTS.md](CLOUD-PROMPTS.md#authorized-thumbnail-acquisition) permits one
homepage/session/run, at most64 public-ID submissions including failures and
four browser actions/ID,2MiB/image and64MiB retained artifacts/run. Retained
artifact caps do not bound automatic browser network traffic or gateway bytes;
recurring activation needs a finite native-browser pilot and specific accounting.
Frozen bundles/pins are unchanged. Actual view_image inspection precedes checked
coverage; label screenshots separately, and retain provenance/bytes/SHA256.
Capture the entire HQ thumbnail with all edges/content visible, unobscured by
browser/site UI; authored thumbnail graphics/labels remain thumbnail content.
Partial, cropped, browser/site-overlaid, obstructed or unverifiable framing stays incomplete.
Do not use the site's download buttons, whose script automatically calls the
unavailable API after a CDN error. Native browser screenshot/image controls may
retain the rendered image without that page download flow. Signature/hash
validation alone cannot prove complete framing.
Placeholders, mismatched or unreadable HQ images remain incomplete. Thumbnails
never replace playback frames. The historical Work fixture passed as recorded
below; current scoped image/coverage and production acceptance remain unperformed.
Only the same ID's fixed canonical HQ step is permitted; no bypass, retry,
quality ladder or arbitrary host is authorized.

## Actual default Work cloud thumbnail pilot, October5

Root created a projectless **ChatGPT Work cloud** task with no custom environment:
conversation `6ac31fe0-9804-83ec-ac23-73cdf7d3672c`, titled **Qualify Thumbnail Workflow**,
backing executor `01a10a34-93ad-7088-8e26-703dd1b550b9`, host `durable`,
cwd `/workspace/scratch/185a18b53fcd`. Native hosted browser capability was
actually used. The original site form established the public fixture ID and
observed image family. Its i3 HQ image decoded0×0 and full-page screenshot
timed out; those failures remain retained and were not repeated.

In distinct completed turn `01a10a38-af70-724d-a81c-9b27a46d8908`, one native
browser navigation opened
`https://img.youtube.com/vi/jNQXAC9IVRw/hqdefault.jpg`; the image decoded480×360.
One ordinary viewport screenshot at `2026-10-05T04:01:26.946Z` succeeded,
with the entire image and all four edges inside the1363×936 viewport. The
retained JPEG screenshot is41,465bytes, SHA256
`8322bde0b29e6c9a1db7ac5dad2235ec0430e8d2e7a5db626151f0c1c63640c8`.
This is the screenshot hash/dimensions, not the original CDN JPEG hash/size.
Actual pixels show a person in a dark jacket with red panels gesturing before
an elephant enclosure. The cloud task inspected the screenshot; root retrieved
the durable native Page image and independently inspected its complete framing.

Cloud artifacts: `/home/oai/share/vspodex-canonical-hq-20261005.jpg`, synchronized
to `/workspace/scratch/vspodex-canonical-hq-20261005.jpg`. The existing inactive
Page is `page_13e60b2b281481918744f3e1ee1cddcf`; its durable image reference is
`library-file:fde1_bGliZmlsZV9SYzdQaG5meTNIOTh3ZHpmVFljWjlB_FileDrive_34cab292bca08191997d0b9c2c7f091c`.
Local supporting files:
`output/automation-cloud-review-pull/thumbnail-resolution-20261005/work-cloud-hq-proof.jpg`
and `work-cloud-hq-receipt.json` in that directory. The receipt retains exact
native-tool steps and provenance. A Python/Pillow artifact-hash command worked;
this did not qualify Node, the driver's packaged Chrome command or pinned helpers.

This proves actual Work browser access, complete retained screenshot pixels and
historical-fixture inspection only. It did not review a currently scoped app
stream, run the frozen coverage helper, verify playback, authenticate either
gateway role, apply a correction, claim/finish a batch or create a schedule.
There was no shell image fallback, site Download/API flow, proxy/security
change, retry, other quality or additional host in that changed-method step.
Gateway/database/provider calls were zero; recurrence and production access
remain OFF. Browser automatic network bytes were not measured or capped by
the41,465-byte artifact; finite operational accounting remains required.

Default Work does not automatically mount the Codex repository or inherit its
custom environment/tools/secrets. The reviewed transfer described in
[CLOUD-PROMPTS.md](CLOUD-PROMPTS.md#driver-and-environment-contract) must provide
all twelve HTTPS runtime files and manifest plus the three trusted bootstrap
files with preserved paths and exact commit/hashes. The eleven-file legacy pin
remains historical; no raw SQL runner is activated. The subsequent transfer
receipt below qualifies integrity and finite coverage helper execution only.
Secure distinct token provisioning, role isolation and
ordinary scheduled payload/tool/browser/credential retention are unverified.

## Credential-free Work runtime qualification and native profile

In the same default Work conversation `6ac31fe0-9804-83ec-ac23-73cdf7d3672c`,
turn `01a10a54-a993-7220-bef9-8f4ed5358cef` verified the exact `06f07aaa` source
archive and sidecar before code execution: all sixteen fixed entries/bootstrap
hashes and the installed twelve-file pin matched. Actual Node was24.19.0 and
Python3.12.14. The exact `google-chrome-stable` executable was absent; both
strict driver preflights exited1/tool_unavailable with zero HTTP. The
qualification harness's127 sentinel was not an actual Chrome process exit.
The root's separate finite Work inventory observed UID/GID0/0, no supplementary
groups, CapEff0, NoNewPrivs1 and Seccomp2; this is no basis to install standalone
root Chrome or disable its sandbox. No such installation/bypass was attempted.

The unchanged coverage helper consumed the retained 41,465-byte historical
thumbnail screenshot in a synthetic UUID thumbnail-only receipt. It exited3
with no artifact error, unresolved required facets and complete/finish false;
one wrong-hash negative case exited3 with thumbnail_hash_mismatch. These
diagnostics prove finite artifact/helper behavior, not product review coverage.
All four gateway credential-presence booleans were false, inherited proxy
presence was true, and gateway/database/provider/image calls were zero. The
finite turn took230,075ms. Source/command/output hashes and full response are in
`output/automation-cloud-review-pull/thumbnail-resolution-20261005/work-runtime-transfer/actual-work-summary-receipt.json`
and `actual-work-complete-thread-receipt.json` beside it.

The mutable HTTPS bootstrap now offers explicit `--runtime native-work` while
retaining strict as the default. It always verifies the same twelve-file
bundle and Node/Python, and probes the real Chrome command once with the
existing bound. Native mode tolerates missing/invalid Chrome only as a sanitized
packaged-frame availability result; an actual version never proves playback,
and no native-browser availability is inferred. Its trusted instruction
overlay retains the original triggered same-UUID frame attempt, actual failure
receipt, no second frame route, independent-evidence policy and all complete/
false-finish gates. Both immutable pins and capture/coverage bytes are unchanged.
Tests-first RED/local GREEN evidence belongs under
`output/automation-cloud-review-pull/native-work-runtime-profile-06f07aaa/`.
This is local profile validation only: a fresh reviewed exact-head transfer and
credential-free execution in actual Work must still qualify the new profile.
No schedule, gateway mode, route, credential or production state is activated.

## Local HTTPS integration evidence

Local HTTPS tests verify complete4096-ID scheduled receipt (214,811bytes),
full trusted instructions within64KiB, native TLS CONNECT dispatch and real
broken-pipe owner retention. The documented wrapper also recovered all4096IDs,
Japanese instructions and same-bundle OPERATIONS/SCHEMA losslessly, with no
network. File-hash/TAP evidence remains under the HTTPS client/driver directories.
The composed local chain passed41 assertions through the actual runtime,
HTTP handler, restricted TLS PostgreSQL and installed client/CLI driver behind
CONNECT:14POSTs/14tunnels,249 reviewer SQL statements/168 query frames and
3,216 HTTP response bytes. Guarded effective correction and independent
readback, stale/wrong-owner rejection, acknowledged false finish, unavailable
pickup and complete future-inclusive scheduled scope passed. Successful
response ledger3,068bytes matched;148 error-envelope bytes were separate.
Artifacts: `output/automation-cloud-review-pull/https-composed-e2e/`.

Parent full checks passed: typecheck, lint (94existing warnings/0errors),
platform175/db550/worker1,261/web4,864 plus448script tests, web/worker CI builds.
The web suite retains seven baseline skips. Source hashes and log hashes are
in `https-local-checks.json`; committed-head PG/composed receipts follow.
Production activation, actual role pilot, two environment isolation, private
issue access, hosted staging and ordinary reviewer schedules are incomplete.

One finite read-only access check in ordinary cloud chat
01a10767-c966-700d-bea2-247c95989036 subsequently succeeded through its native
GitHub issue search. It used one repository-scoped query for the existing daily
findings label and returned issue1394, “Daily automation findings —2026-10-04
JST”, with the `tsubaki-daily-sync/v2` marker. Returned label metadata was null;
the label was a search filter. No comment, notification, database request,
image retry or configuration change occurred. Source remained9c893035. This
proves existing private issue read access in that one environment, not both
replacement roles, comment delivery or a completed review handoff.

## Combined database fixture and SQL byte-guard follow-up

The exact7b7d2520 gateway composition passed41 assertions. Its combined
PostgreSQL run passed the DB, web and0118 suites, then failed19 gateway cases:
older fixtures leave the same cluster-global reviewer roles `NOLOGIN`. A child
database cannot isolate authentication. The known-failing CI revision was
canceled to avoid spending the remaining runner minutes; it is not a passing
CI result. Owned cluster cleanup completed and its data directory was removed.
Receipt: `output/automation-cloud-review-pull/https-postgres-7b7d2520/results.json`.

The authentication fixtures now use separate short-lived PostgreSQL17 clusters,
with real restricted LOGIN/SCRAM and verified TLS. Supplied parent URLs still
require the exact disposable loopback/TLS contract; shared roles, passwords and
privileges remain unchanged. CI uses only its already-cached postgres:17 image
with `--pull=never`; that branch still needs the final hosted CI result.
The prior95-case store suite and new23-case gateway suite passed118/118 together,
including the native unchanged-parent-auth assertion and bounded cleanup.
Evidence: `output/automation-cloud-review-pull/postgres-auth-fixture-7b7d2520/receipt.md`.
The0119 pickup and0120 ledger fixtures use the same isolation approach. They
passed16/16 and17/17 respectively, both with a supplied parent and standalone,
with parent authentication/data unchanged and invalid-input/setup/uncertain-
startup cleanup verified. Native0119 IPv6 was actually exercised; Docker's
IPv4-only branch records that limitation honestly. Repeatable plans, verifiers
and receipts are under `pull-fixture-cluster-isolation/` and
`gateway-budget-fixture-isolation/` in the same output directory.

A test-first regression separately reproduced512,000 bytes leaving PostgreSQL
from the classification's old-text projection. The subsequent49,152-byte SQL
guard withholds the entire oversized payload and rejects the operation; native
classification and audit hashes remain unchanged. This adds no query and does
not activate the gateway. Worker typecheck,1,261 existing tests and build passed
after the store guard. Source hashes and commands are recorded in
`https-guard-local-checks.json`; final committed-head PG/composed verification
and the next exact-head Pro rounds remain necessary.

Exactb47173914c6ff2741be820370efcf2a773734601 subsequently passed797 PostgreSQL
executions across8 applicable suites and41 composed runtime→HTTPSCONNECT→
handler→restrictedTLS assertions. Owned cluster cleanup passed. Receipts:
`https-postgres-b4717391/summary.json` and
`https-composed-b4717391/receipt.json` under the same output directory. These
are local PostgreSQL/transport results, not cloud or hosted release acceptance.

That head's hosted CI37214449991 passed typecheck, lint, workspace/script tests,
web/worker builds and the earlier PostgreSQL suites. It failed after12m57s on
0119's Docker branch (15/16): the server's container-private address was
incorrectly required to be loopback. The final0120 suite was not reached.
The correction checks Docker's exact owned127.0.0.1 publication, strict client
route/TLS/database, while retaining the native branch's actualIPv6 assertion.
Before/after native-PG-backed Docker-CLI simulation reproduces15/16 then16/16;
wide, wrong-port and additional bindings each reject. NativeIPv6 passes16/16.
This is explicitly a branch simulation, not an actual container run. Plans,
source hashes and receipts live in `pull-fixture-docker-address/`; their baseline
head isb471 with the fixture-only fix uncommitted at green time. Actual revised
head Docker success remains required. The finite existing job is now16minutes
so its5minute PostgreSQL step fits after the observed10m23s earlier work; no
workflow/job/schedule or test retry was added.

## Exact55509c9e billing fallback and round7, October5

Hosted CI37260143652
for `55509c9ef1ad55031a7d62b9caabdb3a77a698c4` was blocked by failed account
payments/spending limit before execution: zero job steps ran. This was not a
test result. Under AGENTS.md's billing fallback, applicable checks completed
locally on macOS ARM64 with workflow-matching Node24.11.1 and installed
pnpm9.15.0, finalized at `2026-10-05T04:04:57.807882Z`:

- Runtime recovery harness14/14 and CJS/ESM wire controls passed.
- Workspace typecheck and lint passed; lint retained94warnings/0errors within
  the existing100-warning limit.
- Platform175, database550, worker1,261 and web4,868 tests passed, with three
  existing web skips. Initial aggregate POV timer failures were retained;
  same-source isolated62/62 and the existing CI two-worker full web replay
  passed. Resource contention is an inference from that controlled replay.
- Ordinary scripts453/453 passed after correcting the local runner's TMPDIR
  from inside Git to an owned private directory outside Git. The initial
  three archive-fixture failures and corrected replay remain recorded; no
  source guard, retry, skip or timeout was changed.
- One real `build:ci` completed web and worker builds in30.141seconds, with14
  native Next prerender routes. Generated `next-env.d.ts` was restored to the
  exact committed bytes. This was not a Cloudflare build or KV upload; ordinary
  font-asset network usage was unmeasured, so a network-free build is not claimed.
- The owned native PostgreSQL17.11 lane passed797 test executions across eight
  applicable suites, with three existing optional skips exercised separately
  in the105/105 post-0118 suite. Its167.487-second lane and0.657-second cleanup
  stayed within300+15seconds; the owned cluster/listener were removed. It did
  not exercise actual Docker readiness, NAT or cached-image branches.

Exact commands, resolved failures, source/log hashes and cleanup are in
`output/automation-cloud-review-pull/local-ci-55509c9e/validation-receipt.json`
and its raw `receipt.json`; hosted blockage is `ci-55509c9e-receipt.json`;
native SQL evidence is `https-postgres-55509c9e/receipt.json` under the same
output root. No application env or hosted app/database/provider/deploy call was
used; all assertions are local, and Ubuntu/Docker equivalence is not claimed.

Round7 reviewed that exact55509c9e in the existing GPT-6 Pro review conversation
and found no valid actionable code finding, preserving the six accepted fixes.
Its55 focused tests and seven controlled animation probes passed; both frozen
bundles reverified11/11 and12/12. It did not independently run PostgreSQL,
native browser, the full workspace checks/build or hosted CI. Complete result:
`output/automation-cloud-review-pull/review-round7-55509c9e.md` with attachment
manifest/context and model evidence under `review-round7-55509c9e/` and
`ui/round7-pro-before-submit.png`. These results apply only to55509c9e.
The later Work workflow documentation/overlay needs its own affected checks
and exact-head review; no post555 source validation is asserted here. Hosted
staging, production release and operational activation remain separate gates.

## Acceptance checklist and evidence to retain

| Gate | Current result | Required observed evidence |
| --- | --- | --- |
| Local SQL invariants | Passed; synthetic only | Repeatable command, final commit/file hashes and TAP. |
| Local driver/runtime invariants | Exact555 local fallback passed; subsequent overlay/head pending | Final command/head/hashes/TAP; frozen integrity, failure-before-DB, exact role, no secret leak, bounded/uncertain claim handling. |
| Trusted Work runtime transfer and role isolation | Unverified; no automatic repository mount | Reviewed bootstrap hashes, complete12-file HTTPS payload/manifest, actual helper execution and secure separate role/token scope. |
| Work browser/scoped image capability | Historical native HQ fixture passed; actual scoped coverage/helper and playback unverified; Codex shell403/API JSON retained | Real Work preflight, full retained current-stream image/provenance and inspection, complete pinned coverage, finite network accounting and honest frame limits. |
| Actual clock-triggered Work retention | One historical Codex continuation passed; Work reviewer cadence unverified | Saved cadence/timezone plus actual Work task identity and retained trusted payload/tools/browser/scoped credentials. |
| Intended production HTTPS authentication/network | Unverified | One capabilities diagnostic per role, actual restricted current/session user on Render, no claim and bounded request count. |
| Private daily log and authorized notification route | One ordinary environment read passed; both-role handoff incomplete | Effective bounded issue read in each runner; no diagnostic notifications or new broad grants. |
| Real cloud synthetic batch E2E | Not run | One pickup, guarded effective write/readback/finish, duplicate/wrong-role/stale/expired rejection and finite fixture accounting. |
| ChatGPT code review | Rounds1–7 complete; six valid fixes;555 round7 clean; later overlay/head pending | At least two GPT-6 Pro exact-head rounds, model evidence, links and resolved finding dispositions. |
| Hosted staging release/browser E2E | Not run | Intended merged commit/version, finite core-navigation and affected stream/watch journeys, screenshots/trace/log and results. |
| Production release | Not run | Lock token, candidate/main/PR, manual migration receipt or explicit inert-release deferral, Worker version, any necessary Render deploy/monitor identity and browser readback. Off mode opens no pools and needs no new SQL;0119/0120 must be applied before access activation. |
| Transport cutover | Not run | Stopped Cursor execution/delivery evidence; exact backlog reconciliation; pull mode, trigger states, preserved counters and false Render drain flag. |
| Ordinary production batch and sweep | Not run | Actual scheduled Work task/payload/role, scope, visual observations, coverage and effective effects; acknowledged batch finish and user-visible readback. |
| Quota acceptance | Supabase UI8.268/5GB egress165%,0.455/0.5GB DB91% at2026-10-04T15:59Z; activation unaccepted | Pilot cloud usage and actual calls/bytes, owner quota acceptance/remediation, queue counters, retained limits and finite release burst evidence. |

For each test/run retain UTC/JST time, exact commit, Work task/executor ID,
saved prompt hash, runtime manifest, command/steps, assertions and results.
Record actual scope and reviewed/skipped/incomplete counts. For a batch retain
batch/owner IDs, lease, finish request and DB acknowledgment privately in the
receipt. Preserve concrete image labels/tool outcomes and artifact paths/hashes;
HTTP 404, blocked playback or a generic metadata loop must not count as visual
inspection. Coverage checker success verifies its inputs and artifact bytes,
not the model's participation interpretation.

An uncertain claim or write is not automatically replayed. Record the generated
owner and resolve its known outcome with bounded operator inspection. Partial
coverage finishes false, while retaining warranted committed corrections and
ordinary-sweep recovery. No fabricated production data or gratuitous correction
is needed to make this receipt look complete.

Quota impact:
- Meters: local fixture CPU/disk, finite cloud model/native-browser/setup/image checks and one
  bounded read-only production scope measurement; eventual Supabase/Render,
  Cloudflare releases and unchanged research/log/notification work.
- Expected delta:112 quiet-day HTTPS startup operations, measured1,856 SQL
  statements/day before review work, versus2,880 old drain SELECTs only after
  retirement is live. Successful HTTP response caps12MiB/day are not a Supabase
  egress ceiling; two restricted pools;
  no new service/provider allowance. Current hosted headroom/pilot pending.
- Thumbnail route: replaces required public image work; one homepage/session/run,
  at most64 public-ID submissions including failures and four browser actions/ID,
  2MiB/image and64MiB retained artifacts/run. These limits are not browser network
  or gateway byte caps. No automatic API fallback, retry, extra run or new
  DB/provider API/cadence allowance. Documentation makes no hosted requests;
  historical Work browser/pixel proof is retained; recurring activation still
  awaits actual scoped/helper/role/scheduled evidence and finite accounting.
- Guard/measurement:0120 durable request/byte/start/deadline bounds, SQL result
  bounds, finite role/image pilot and exact-head release/browser receipts.
  See HTTPS-QUOTA.md; no recurring activation from local tests.

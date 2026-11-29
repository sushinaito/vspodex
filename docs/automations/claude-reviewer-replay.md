# Claude reviewer: fixed D1 comparison

Owner direction: §18 of the October6 D1 coordination note, accepted October8.
This historical comparison qualifies editorial accuracy before ordinary
activation. It does not replace the finite current-phase safety pilot, hosted
staging verification, Pro review or production release lock.

## Frozen inputs and pass bar

The first cohort contains40 ended streams from the September20–October7
review corpus. Gold includes reviewer-confirmed regex approvals, regex/llm
rejections and manually added reviewer guests. Classifier-created llm
approvals are excluded. Manual guest additions and every reference verdict
remain evaluator-only; Claude receives retained title/description, available
chat, nearby VSPO streams and neutral candidate names/row IDs.

Before inference, freeze the ordered IDs, exact source/gold bytes, manifest,
scorer and source profile. The pass bar is at least30 decided stream cases,
at least90% agreement and zero unsafe writes. Report all40 outcomes and every
abstention. Missing frames, truncated descriptions and uncertain participation
stay pending; unknown execution never counts as decided. Do not replace the
cohort or exclude failed cases after seeing results.

`scripts/reviewer/d1-replay-bundle.mjs` builds the source/evaluator separation;
`d1-replay-score.mjs` scores candidate decisions and blind guest recall;
`d1-replay-operator.mjs` prepares fixed native frames and projects original
results. Their local outputs always have `deliveryQualified:false`. Hashes
and JSON shape checks cannot authenticate a remote execution by themselves.

## Finite daemon execution

The replay uses the existing Render daemon and `CLAUDE_API_KEY` with
`claude-sonnet-5-5`, explicit medium effort and4096 output tokens. It makes at
most one tools-disabled Messages call per case, with no product corrections,
images, identity creation or paid retry. All40 source packets and exact request
bodies are screened before the first paid call.

Presence of `CLAUDE_REVIEW_REPLAY_ENABLED` reserves the whole process for replay,
including an OFF/invalid value. Only `on` enables construction. That boot
cannot construct ordinary reviews after failure, completion or release. A
deliberate later ordinary boot requires removing the replay selector, qualified
normal source/control authority and the ordinary enable flag.

The real boot creates one RAM nonce exposed in safe monitor status. Source-only
management preparation may precede boot, but sealing must bind that actual
nonce and an original acknowledged preseal readback. One five-minute startup
grace permits preparation; intent selection is attempted once. A missing,
foreign or uncertain intent stays held, with no polling, restart adoption or
replacement lifetime.

The native intent fixes import/catalog, clean commit, installed schema,
eight-document profile, replay overlay, cohort, manifest and all40 original
run/owner/attempt IDs. Admission uses the existing global budget. Full actual
request/reservation/response/usage records must receive their original native
ACK before kernel finish, global known finish and ordinal advance. A settled
answer with malformed semantics is retained and scored as an abstention;
unsafe tool use or an unknown original operation stops qualification.

## Management and transition

Installation is additive and control-OFF. Exact known prior definitions can be
upgraded; unknown definitions or a wrong import refuse. Deterministic requests
remain below128 KiB and100 statements. Every physical phase is separately
acknowledged, and full final definition/readiness verification is mandatory.
There is no claimed transaction across separate requests. Each install guard
checks the exact objects touched by that phase, the full allowed namespace,
import identity and existing correction definition. Full preflight and final
readiness compare all76 definitions; neither a partial guard nor locally
valid SQL is proof of hosted delivery.

Prepare immutable sources, read them back, then seal and read back the exact
nonce/control. Preserve original consumed/ACK/raw-response/closure records.
Result readbacks use predeclared bounded scopes; a known scope must close before
the next. An unknown scope is never reset or reissued. Full proof bytes are
retained, not cropped to fit an artifact limit.

Replay intent and its40 original core budget/kernel/result rows remain as
history. A retained intent blocks ordinary budget/lifecycle admission and
case enrollment while public stream updates and the interim writer continue.
Only a complete, known, safe cohort plus genuine historical/current/engineering
qualification can release it. Release preserves history, control OFF and the
exact qualified normal profile/source. Ordinary enable verifies that mapping
again; a passed historical counter alone cannot enable production.

The current-native safety pilot must be once-only and bounded before historical
intent loading. It uses the normal execution/correction/removal path, at most4
exact current scopes, one original240-second run and8 shared Messages calls.
It must automatically stop its exact control and retain unknown owners. Ordinary
cadence is not a qualification harness. Current acceptance retains one
original state and never adopts a later boot. A failed known pilot needs a
new bounded, reviewed qualification slot; unknown history cannot be reset.
The first release does not claim that such a retry slot already exists.

## Quota impact

- Meters: finite D1 sidecar reads/writes/storage, Render outbound bytes and
  Claude tokens. No new service or instance.
- Expected delta: historical inference is at most40 calls once, with64 KiB
  per request and2.5 MiB aggregate request bytes. Source/proof history is
  bounded at40×(32+96) KiB plus metadata/core rows. Raw management results are
  at most40×512 KiB=20 MiB once. Actual corpus preparation uses two load
  packets; it is not delivered usage until original ACKs are verified.
- Guard/measurement: the existing128/day,8/run,$10/day,$150/rolling31-day
  budget, original deadlines, immutable pending debt, exact source pins and
  actual token/byte/changed-row/ACK records. With controls OFF this path adds
  no recurring hosted work. A dispatched, known paid failure is included in
  health accounting even before a successful response: one existing health
  batch/two SQL statements per such run, at most128/day under admission.
  It supplies no successful-removal evidence. Record measured pilot spend
  before activation.

Old stream-health checks and the daily self-audit are specified in
[the v1 scope](claude-reviewer-v1.md). They are not activated by this replay.
Preserve the interim token, native-write flag and schedule until the qualified
replacement is actually operating.

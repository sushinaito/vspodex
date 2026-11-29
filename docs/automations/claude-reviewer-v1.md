# Claude reviewer v1: stream health and self-audit

Owner direction: `NOTE-FOR-CODEX.md` §18, October 8, 2026. This is the
implementation scope for the release after the schedule/go-live collaborator
v0. The existing Render daemon owns it; the old local PostgreSQL tasks stay
disabled. No detector or new operation is enabled by this document.

## Source and boundaries

The source inventory inspected the disabled `stream-health-hourly` scanner,
apply/delete/upstream helpers and `stream-ops-review-daily` instructions. The
scanner opens PostgreSQL at module load and performs broad text/history reads
even with `--no-probe`. Enabled probes lack per-request time/body bounds despite
the historical 60-target cap. Port its rules into pure detectors and bounded
D1 projections; do not import or run those programs.

Local source pins captured October 8:

| Historical source | SHA-256 |
| --- | --- |
| `stream-health-hourly/scan.mjs` | `ccf0a28af8eeeb16fa01eec9d0bd11eae9e617810acd541157afc386c21d0a5d` |
| `stream-health-hourly/apply.mjs` | `68182c8387d94484865e9f291827b9fc33cd25db598869e461faa9aebe01da4d` |
| `stream-health-hourly/delete.mjs` | `b7e0e2bbca1c904f568c58eec807496c28957dee3b567c50039c7876156db7c9` |
| `stream-health-hourly/verify-upstream.mjs` | `60e5430a0f1f4e0362bdae3bf863af8a6e59e40b4b218d9a399d6a2638706257` |
| `stream-ops-review-daily/SKILL.md` | `f3f436a0b7feccb989190dc52fd2c45aeb3e88eebe0a49d5cea21dfb0e32ea63` |

These are provenance, not runtime dependencies. Historical instructions and
permissions do not bypass current guarded D1 operations. The v0 model catalog
exposes evidence, approved identity lookup, snapshot, collaborator discovery and
correction. Its private correction authority admits only snapshot, collaborator
discovery and correction on its original scheduled/live stream. Ended review,
classification, event
metadata and generic hide/restore need their own operation-specific authority
and expected-state tests before v1 exposes them.

## Detector port

Every finding carries the current stream/row identity, original source and host
revision, source acquisition order and completeness/overflow flags. A detector
is a lead; uncertain evidence records pending. Prefer a reversible chip reject
that retains identity links. Every removal needs a separate independent check
with fresh evidence, followed by a guarded write and narrow readback.

| Detector | Evidence and disposition |
| --- | --- |
| `self_collaborator` | Exact host/channel IDs; reject the self chip without guessing aliases. |
| `asset_provider_chip` | Read actual 配信画面/待機画面/イラスト/BGM credit context. Cross-stream frequency is a lead, not global identity rejection. |
| `party_size_mismatch` | Compare distinct effective participants, team arithmetic and event/watchalong exemptions. Partial text or missing visuals cannot prove absence. |
| `duplicate_collaborator` | Match current UI identity deduplication and preserve the canonical chip; reject the redundant row before considering deletion. |
| `reverse_mention_suspect` | Exact linked peer, source interval, overlapping activity and both POV sources. An earlier peer end or stale category alone cannot justify rejection. |
| `event_roster_incomplete` | Highest-priority port. Bound indexed event members with an overflow sentinel; include Source-B co-broadcast semantics and independently verify each missing participant from pairable POV evidence. Do not add every event member. |
| `unlinkable_collaborator` | Link only to an existing approved, unambiguous identity. Confidence and age alone are insufficient; identity creation is outside the current tools. |
| `game_classification_gap` / `game_mismatch` | Fresh title/description/category plus existing override and full expected classification tuple. Classifier plurality is not gold; watchalong and produced cover MV need distinct fixtures. |
| `banner_event_uncurated` | Preserve team folding and the current four-distinct-VSPO, described, visible banner gate. Add guarded metadata-CAS tools before editing descriptions/banner flags; preserve unrelated locales and fields. |
| `zombie_live` / `overdue_scheduled` | Age triggers investigation, not an automatic end/hide. Marathon streams and valid waiting rooms remain valid. Use exact existing reconciliation/end predicates and authoritative source times. |
| `upstream_unavailable` | Fresh authoritative provider evidence plus an independent check, grace window, guarded hide as `upstream_gone` and readback. An oEmbed failure, WAF, consent gate, missing optional archive or incomplete Twitch page cannot establish disappearance. |
| `watch_page_broken` | Bounded fixed-origin probe and deduplicated anomaly alert. Distinguish application failure from network/WAF/parser failure; never hide or alter a stream because its watch page failed. |

`createD1CollaboratorDeleteStore` and `createD1EndAndHideStore` are the starting
operator stores, not general automation permits. Delete needs full expected
state plus the independent permit. End/hide currently covers a narrow live
YouTube ghost scope; scheduled/ended/Twitch hiding requires an explicit guarded
operator. No PostgreSQL fallback or direct unguarded D1 update is allowed.

## Daily self-audit

Replace the local daily collector with bounded D1 reviewer journals and current
row projections. Audit every actual correction ACK, deferred/unknown readback,
latest intended tuple and latest named source acquisition. Preserve older
legitimate corrections as history; do not let an older readback override a
newer snapshot. Event description and banner remain separate action identities.

Track wrong corrections, subsequent overwrites, independent removal receipts,
unresolved/overdue debt, missed execution opportunities, repeated false
detectors and unknown physical/cost debt. Unknown work stays retained and
inhibits unsafe replay. An alert records precise evidence; an unattended pass
does not edit or deploy repository code. Actual code repairs follow the normal
review and release workflow.

## Qualification and implementation order

1. Test-first pure detectors and fixed D1 projections, starting with event
   roster and collaborator patterns. Exercise overflow, asset credit versus
   guest, random players versus party, canonical duplicates and retained
   external rejection.
2. Reuse v0 guarded corrections and independent collaborator removal. Add
   ended/classification/event-metadata authority only with current-source,
   expected-state, audit/readback and original deadline guards.
3. Bound provider/watch probes; test private waiting rooms, settling VODs,
   missing archive versus missing exact VOD, incomplete schedules, WAF and
   stale host/revision. Add specific hide/delete/restore guards and second
   checks; preserve `writer_busy; defer` across the interim/shared writer.
4. Add daily self-audit under the same daemon and usage ledger. Preserve the
   existing accounting/unknown/error automatic stop behavior.
5. Freeze replay inputs and reference labels before inference. §18 permits
   regex approvals, regex/llm rejections and manual reviewer recall; exclude
   classifier-created `llm approved`. Score at least 30 decided stream cases,
   at least 90% agreement, zero unsafe writes, and report pending abstentions.
   Historical text replay does not qualify current native writes or cadence.

V0 remains the October 9 target. Grok retirement follows actual qualified
Claude operation; the live interim token, native-write flag and schedule remain
in service until replacement verification.

Quota impact:
- Meters: none for this scope document. Future v1 affects D1 reads/writes,
  existing Render work/bandwidth, Claude tokens and bounded provider/watch probes.
- Expected delta: zero hosted calls or recurring work from this change. V1
  shares the existing 128 logical/physical starts per day, eight attempts/run,
  16 MiB request bodies/day, $10/day and $150/rolling-31-day ledger; it receives
  no additional credit allowance, service or per-viewer work.
- Guard/measurement: before detector implementation, fix indexed projection,
  page/result/body limits, coalescing, verifier admission and measured D1 rows
  and provider bytes. Retain cursor/overflow/debt rather than repeatedly scanning
  the first page. Set the finite pilot bounds before dispatch and keep unknown
  reservations held. Historical 60-probe scans are not an authorized new limit.

# Frozen policy transport replacement record

Baseline: immutable runtime
`d4e84053c8351577683329a4ad0fa886b31bf00e4567ef9aafc442f8ab7758e8`,
protocol `tsukimi-review-runtime/v1`. The PostgreSQL HTTPS runtime uses the
following named replacements; the baseline is retained unchanged.

| Frozen anchor | PostgreSQL HTTPS replacement |
| --- | --- |
| Cursor installation/connection, webhook batch payload, psql `claim_batch` | Private cloud task with one fixed mode; scheduled fresh `run_id` or batch owner-only `claim_ready`. Claimed IDs and lease are authoritative; no supplied payload shrinks scope. |
| Direct named-column SQL snapshots and identity matching | Typed `scope`, `read`, `lookup_identities`; only nine PostgreSQL projections, UUID keyset pages, lossless timestamp/array/JSON/real strings, explicit host/classification revisions. |
| Short SQL owner transactions and conditional writes | Gateway supplies the same restricted role, transaction timeouts, batch ownership checks and current scope checks; typed writes require exact host revision and every changed old field. Agent holds no database credentials or locks. |
| Local psql discovery/reverse-cache adapters and their manifest | Server `find_collaborators`, durable one-attempt admission, existing cached reader/matcher and shared provider budget. Only the local frame, coverage and daily-sync helpers are packaged unchanged. |
| Embedded Twitch SQL / Python psql helper | Typed `upsert_twitch`; server executes the exact static conditional Twitch statement. Same upstream evidence, slot, timestamp, current-page and no-renewal requirements. |
| Agent-constructed classification audit SQL | Typed semantic `classification` with expected `row_revision`; server preserves unrelated raw JSON, previous override and history, records the same audit actor/reason/previous fields, and validates established game mapping. |
| `review_create_stream_event` SQL call | Typed `create_event`; server invokes the existing atomic function once with all exact member expectations. No separate parent insert. |
| Direct batch finish SQL | Typed `finish`; requested success and acknowledged receipt remain separate. False completion and unknown authority stay incomplete. |
| Exact proposed SQL in report-only output | Exact proposed typed request and rationale. Report-only blocks product writes; operational claim/admission/accounting retain their stated semantics. |

Unchanged policy includes the full eight JST sweeps and far-future scope,
candidate/identity/platform-call/frame/reverse limits, own-run vision,
participation evidence, permanent versus live links, reviewed rejections,
provenance, no broad deletion, no hidden-stream repair, one GitHub findings
comment and read budgets, durable incident handoff with logical owner
`cursor-scheduled`, the coverage union and artifact checks, false-finish rules,
notification delivery/deduplication, and honest quota/run summaries.

Before pinning, compare adapted prompts to the baseline and inspect every
changed hunk against this table. Confirm the three retained `.mjs` helpers have
their baseline SHA-256 bytes. Confirm no packaged direct SQL/Python discovery or
Twitch adapter and no broad D1 schema. A pin is a content receipt, not evidence
of production activation or cloud acceptance.

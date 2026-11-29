# PostgreSQL HTTPS runtime acceptance plan

Write these failure expectations before constructing or pinning this runtime.
They supplement the frozen review policy; they do not replace visual inspection,
coverage, shared findings, or the production release gates.

| Failure or boundary | Required outcome and finite verification |
| --- | --- |
| Wrong role, mixed role credentials, raw database credentials, wrong path/protocol, malformed JSON | Client rejects before dispatch; server uses the dedicated LOGIN role and rejects unknown operations. No broader connector or SQL fallback. |
| Quiet 30-minute pickup | One owner-only `claim_ready`; unavailable work creates no durable run. No research, coverage fabrication, or extra pickup. |
| Lost claim response, connection interruption, malformed/truncated response, output artifact failure after dispatch | Outcome is unknown; retain owner UUID when exposed, do not retry/reclaim, do not research without a proven claim, and do not report an applied correction or successful finish. |
| Scheduled run replay, expired lease, role mismatch, owner lost, out-of-scope host | Reject or defer without renewal, a new UUID, a second claim, or switching roles. Prior committed repairs remain visible; incomplete work receives the existing owned handoff. |
| Host metadata changed, classification changed, writable row changed | Server compares exact `host_revision` and changed-field expectations (classification `row_revision`); no overwrite, expectation refresh to force an old decision, or retry. |
| Query page/row/byte capacity exceeded | Stop honestly as incomplete. UUID keyset pages preserve all in-scope IDs; never truncate distant schedules, use an unfiltered table dump, or treat an incomplete snapshot as complete. |
| Request, run-start, response-byte, reverse-attempt, or queue daily budget exhausted | Durable accounting rejects/defer; no local counter reset, deploy/restart bypass, extra full sweep, direct SQL, provider call, or Grok-budget borrowing. Test the last available request/byte/start concurrently. |
| Response-byte charge rejected after a product mutation | Product transaction rolls back; separately committed admission remains consumed. No success receipt. |
| Reverse discovery empty, denied, truncated, unavailable or already attempted | Inconclusive; retain uncertainty and existing finite evidence routes. One durable attempt per run, at most one scoped host and two approved external suspects. |
| Twitch stale observation, wrong identity/slot, newer broadcast/page, changed timestamp, zero changed rows | Deferred/already available as actually observed; no expiry renewal, guessed VOD, duplicate live page, or applied claim. |
| New event stale/busy/conflict/out of scope | Parent and all memberships remain atomic; no orphan event, alternate slug, broader permission or retry. |
| Classification unknown mapping or audit capacity | Unresolved/deferred; preserve raw JSON, previous override/history and actor evidence. No generic raw JSON mutation. |
| Thumbnail missing, frame diagnostic rather than broadcast, helper mismatch, unresolved participant, pending correction | Coverage is partial/blocked. Byte-identical checker must reject false completion; no provider vision, subagent, alternate player, or sandbox bypass. |
| `finish(succeeded:false)` acknowledged | Records a failed batch. Keep requested outcome and acknowledgement separate; acknowledgement is not review success. |
| GitHub/notification quota, missing capability, uncertain delivery | Follow the frozen finite budgets and durable deduplication rules; report `handoff_recorded=false` when unrecorded. No repeated all-clear or diagnostic ping. |
| Package mismatch or mutable checkout helper | Refuse the runtime. Manifest checks every packaged file, and frozen local evidence helper hashes match byte-for-byte. |

Local proof is finite: client transport tests; disposable PostgreSQL store and
ledger integration (including concurrency, expiry, reapply and UTC rollover);
runtime pin/parity checks; coverage negative cases. Hosted acceptance still
requires the actual cloud executor, private fixed-role environments, proxy/TLS
reachability, usable vision/artifacts, retained unattended schedules, bounded
staging gateway receipts, hosted staging browser journeys, exact-head review,
and the authorized production release sequence. A local pass proves none of
those hosted gates by itself. No hosted call is needed to assemble this bundle.

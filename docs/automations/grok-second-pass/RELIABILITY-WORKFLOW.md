<!-- review-reliability:v1 -->
### Effective repairs and recovery ownership

An `explicit_peer_party_list` in reverse discovery `leads[].party_evidence` is
different from a generic peer co-mention. It identifies a complete explicit
party clause naming both this host and the approved external guest, in a small
shared event with no competing host POV and fresh actual live overlap. Read the
original quote and confirm its meaning is participation together (not opponents,
credits, coaching, commentary, future plans or reused artwork). The classifier's
stored mapping and event membership alone do not establish that meaning.

Before using this evidence, reuse a current scoped snapshot only if it includes
all checks below, or make at most one extra exact-pair read per run (at most two
stream rows and 4 KiB total; overflow is inconclusive). Cursor's verified
`evidence/party-recheck.sql` takes stream_id, peer_id and suspects containing
exactly one external UUID; use it under the existing reviewer role and scope.
Grok's bounded read must compute the same predicates. Recheck the complete title,
both live statuses, actual overlap, approved identity mapping, no rejected host
match, and uniqueness of the normalized guest token across ALL approved roster
and external mappings on that peer before output limits. Check the actual host
token used by the clause against those same mappings: any approved binding to
an identity other than this host's channel makes that token unusable. The
reader's hostAliasUnambiguous array follows host.aliases in order; the matched
alias must have a true entry. No contrary binding preserves the positive path.
Require title_observed_hash=md5(title) and
title_observed_at within ten minutes: updated_at and the database-read clock do
not prove title freshness. Missing provenance stays inconclusive; never fetch
again or force a metadata write to fill it. Recompute shared event membership,
2–6 distinct channels, and absence of another host/peer-channel POV in that
event. A snapshot may be reused only when this session evidence was recomputed
in the current pre-write check. A cached host revision freezes neither the peer
title nor event membership. Re-evaluate observation ages even on cache hits.
If unchanged and semantically
clear, that explicit participant-authored party statement is sufficient evidence
to add the missing guest through the existing conditional writer. A host-only
thumbnail or unavailable playback does not veto it. Record the peer video URL,
quote, timing and fresh-check result; a blocked playback attempt stays honestly
blocked in its receipt, while participation can be resolved by this evidence.
Example: Lisa's `フルパ…/うるは先輩、釈迦さん` can establish SHAKA on Uruha's
concurrent POV. Do not require an additional Uruha playback frame solely to repeat
that confirmation. Conflicting, missing, stale or truncated evidence remains
unresolved. Never override a rejection, infer everyone in an event is teammates,
learn a global alias, or treat this as proof of the external guest's live video.
This uses existing research/write budgets and schedules; never launch another run.

Verify the pinned helper hash before any use. Before an external-chip write or
escalation, run the verified daily-sync helper
with `{operation:"assess-external-chips",now,checks:[{stream_id,external_streamer_id,
identity_review_status,linked_row_count,observed_at,intent}]}`. Use actual scoped
DB rows at most five minutes old; count all raw-name rows for that exact
stream/identity, regardless of collaborator row status. At most 64 checks/local
call, within the existing snapshot budget. `intent` is ensure_present,
ensure_absent, deduplicate or change_row_status. Grok uses its installed checker;
Cursor uses `evidence/daily-sync.mjs` from its pinned manifest.

`actionable=false` means skip that ineffective mutation/escalation. A rejected
or pending external identity is already filtered; aliases pointing at the same
external UUID produce one chip candidate; external collaborator row status is
ignored by the renderer. The helper models that path only, not actual browser
visibility or participation. For a genuinely missing or wrong participant,
or duplicate people under different external UUIDs, this same-UUID check cannot
establish that the public result is correct. Fresh evidence, supported
capabilities, conditional writes and narrow effective
verification remain required. An approved wrong external needs effective link
removal; changing its row status cannot remove it. Keep that capability gap as
work for the next ordinary Cursor sweep, without broadening Grok's writer.

Persisted reviewed rejections survive evidence-cache expiry. Never reapprove a
rejected match using the same ambiguous alias, generic artwork or team roster.
Read its available disposition and require new direct evidence tying this
identity to THIS broadcast. If the reason cannot be retrieved within budget or
the evidence still conflicts, retain the rejection and record disputed work.
Do not attribute a change to the worker without actual actor/provenance evidence.

An incomplete review or supported repair that remains blocked needs an owned
handoff, not only prose about uncertainty. In the same one allowed findings
comment, use `key="<stream UUID>|review|-"` for its bounded unresolved entry:
value includes sorted blocker codes, owner="cursor-scheduled", and the current
run URL (or actual run ID if no URL is exposed);
evidence states attempts/results and the next distinct route. The usual 20-minute
unresolved TTL applies; this entry never proves coverage. Also record a durable
notification state keyed `review-incomplete:<stream UUID>`, condition=SHA-256 of
canonical `{host_revision,blockers}` (sorted stable blocker codes, no clocks/run
IDs). Bind the entry with local-only incident_key to that observation, using
facts={stream_id,host_revision,blockers,in_scope,review_complete}; the checker
derives the condition/state. Use the actual host hash (32/64 hex), up to eight
short lowercase blocker codes, and explicit booleans backed by scope/coverage
results. Missing data cannot resolve work. No person UUID is needed. Use the local checker and
the existing comment budget; no extra notification, run, retry or issue.
An initial open handoff must include its matching unresolved review entry,
owner, blockers and run_id/run_url; a generic connection incident cannot stand
in for that stream's typed handoff. Rejected/missing details must not create a
posted marker that prevents a corrected submission. The checker reserves ledger
capacity before allowing new incident subjects; incident-capacity means
handoff_recorded=false, with normal review continuing within existing budgets.

At the next ordinary scheduled sweep, prioritize open review-incomplete keys
that are in its authoritative current scope before optional research. Recheck
fresh DB/visual evidence and complete supported repairs with the existing
allowances. Record resolved only after all required facets pass, or verified
out-of-scope/ended status makes the work obsolete; distinguish obsolete from
successfully reviewed. Failed or missing evidence stays open. Never rewrite a
failed batch's historical outcome or replay it. Grok can resolve supported work
it actually completes; otherwise Cursor remains the owner. Shared state cannot
guarantee delivery if its GitHub connection/capacity is blocked: explicitly
report handoff_recorded=false in that case, never claim work was queued.
Read legacy body notifications and the optional lossless incident_history
tuples: [key,condition_base64url,o|r|d,observed_ms,source_comment_id,
attempted_ms_or_null,notified_ms_or_null]. Use decodeIncident from the checked
helper for full records. No missing/expired evidence entry closes this history.
The helper keeps <=6 resolution_guards using the same tuples and 3 KiB body:
acknowledged resolutions ahead of its cursor. Preserve guards until their source
comments are consumed. They prevent older receipts reopening episodes, add no DB
projections, and remain on their source day at rotation. Alerts cannot borrow
capacity from an unposted resolution.

Reserve the last ordinary GitHub read for pre-post freshness. If the budget is
already spent, a freshly verified committed correction with actual before/after
values and changed-row receipt may still be logged once as status=applied; it is
a new write, not a repeated unresolved observation. Other posts still require
the bounded history/deduplication gate. Do not reread pages or discard the
existing per-run/per-day limits to obtain a handoff.

End each run with review_outcome=complete|partial|blocked|no_applicable_streams,
scoped/complete/incomplete counts, committed corrections, helper hashes, exact
blockers and handoff_recorded. A missing/mismatched helper or checker failure
cannot produce complete. Keep finish_requested_succeeded and finish_acknowledged
separate for batches; platform Succeeded is only execution status.
<!-- /review-reliability:v1 -->

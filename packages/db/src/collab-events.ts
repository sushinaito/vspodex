/**
 * The collaboration ⇄ co-participation size gate — single source of truth.
 *
 * Tsubaki draws a hard line between two things that look identical in the
 * `stream_event` / `stream_event_stream` tables:
 *
 *   COLLABORATION — a small set of streamers who are broadcasting *together*
 *     (a duo, a 5-player custom lobby). Co-membership here IS evidence that
 *     they are collaborating, so members may render as "feat." teammate chips
 *     on each other's watch pages, and the event may chain in more streams
 *     via the orphan-attach sweeps.
 *
 *   CO-PARTICIPATION — a large multi-team / server event (a tournament, a VCR
 *     Rust server, a hashtag-anchored festival). Membership is NOT evidence of
 *     collaboration: two members may be on OPPOSING teams, or may never
 *     interact at all. These must stay inert to every collaboration signal and
 *     surface only as a neutral event affordance (the "also in this event"
 *     badge), never as "feat." chips.
 *
 * `COLLAB_EVENT_MAX_CHANNELS` is where that line sits, measured in DISTINCT
 * participant channels. It is also defense-in-depth: it structurally caps the
 * blast radius of any future mis-anchored event. Both production incidents of
 * this shape (the RemiaAotsuki hashtag mega-event, the Toto LVG-footer
 * phantom collabs) grew by an over-large event feeding its own membership
 * back into the collaboration signals.
 *
 * INVARIANT: **every** query that treats same-event membership as a
 * collaboration signal MUST apply this gate. The constant used to be declared
 * by hand in both apps/web and apps/worker, and the predicate hand-copied into
 * four call sites — two of which silently forgot it. That omission is exactly
 * how the incidents above escaped: an ungated path re-derives "these channels
 * are teammates" from a 30-channel tournament. Import from here; do not
 * re-declare the number, and do not hand-roll the comparison.
 *
 * The helpers below are split so both call-site idioms can share the same
 * threshold and the same operator:
 *   - web (apps/web/lib/events/queries.ts) inlines a correlated scalar
 *     subquery → `collabSizedEventSql(eventChannelCountSql(...))`
 *   - worker (apps/worker/src/lib/group-events.ts) materialises the count in
 *     an `event_sizes`-style CTE and gates on that column, so it passes the
 *     CTE column straight into the predicate helper.
 * Both directions of the gate are exported because they are complements: a
 * stream's chips come from collab-sized events, its badge from the rest, and
 * an off-by-one between the two would make some events show neither.
 */
import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

/**
 * Above this many DISTINCT participant channels an event is co-participation,
 * not a collab team. Six covers the realistic ceiling for a team that is
 * actually playing together (a full 5-stack plus a host/commentator); a
 * tournament bracket or a server event clears it immediately.
 */
export const COLLAB_EVENT_MAX_CHANNELS = 6;

/**
 * Scalar subquery yielding an event's DISTINCT participant-channel count.
 * `eventId` is any SQL expression resolving to a `stream_event.id` — an outer
 * column (`sql\`ses_self.event_id\``), a CTE column, or a bound parameter.
 *
 * Deliberately UNFILTERED: no `is_hidden`, `review_status` or status
 * predicates. The gate must measure how big the event actually is, not how
 * much of it the surrounding query happens to be looking at — otherwise the
 * same event would be collab-sized in one query and co-participation in
 * another, and a stream could pick up "feat." chips from a 40-channel
 * tournament just because the caller had already narrowed to approved rows.
 *
 * The internal aliases are `_sz`-suffixed so the fragment can be spliced into
 * a query that already aliases `stream` / `stream_event_stream` without the
 * inner names shadowing the outer ones it correlates against.
 */
export function eventChannelCountSql(eventId: SQLWrapper): SQL<number> {
  return sql<number>`(
    SELECT COUNT(DISTINCT s_sz.channel_id)
    FROM stream_event_stream ses_sz
    JOIN stream s_sz ON s_sz.id = ses_sz.stream_id
    WHERE ses_sz.event_id = ${eventId}
  )`;
}

/**
 * Gate for any query that reads same-event membership as a COLLABORATION
 * signal ("feat." chips, orphan-attach chaining). `channelCount` is a SQL
 * expression yielding the event's distinct-channel count — either
 * `eventChannelCountSql(...)` inline, or a column from a CTE that already
 * aggregated it.
 */
export function collabSizedEventSql(channelCount: SQLWrapper): SQL<boolean> {
  return sql<boolean>`${channelCount} <= ${COLLAB_EVENT_MAX_CHANNELS}`;
}

/**
 * Complement of {@link collabSizedEventSql}: the events that may only surface
 * as the neutral "also in this event" badge. Kept here rather than inlined so
 * the two halves can never drift into overlapping or leaving a gap.
 */
export function coParticipationEventSql(channelCount: SQLWrapper): SQL<boolean> {
  return sql<boolean>`${channelCount} > ${COLLAB_EVENT_MAX_CHANNELS}`;
}

/**
 * The ±6h "same broadcast slot" window. A multi-round collab (APEX, 歌枠,
 * PUBG) clusters its per-round broadcasts within a few hours; 6h covers the
 * longest real collab without bridging into the next day's slot.
 *
 * This is the *outer* bound only — see {@link coBroadcastSql}, which also
 * requires the two broadcasts to genuinely overlap in time. apps/web also
 * uses the bare window for non-collaboration purposes (picking a chip's
 * link target, multi-view suggestions).
 */
export const CO_BROADCAST_WINDOW_SECONDS = 6 * 3600;

/**
 * Assumed end of a broadcast whose real end time we don't know yet.
 *
 * Ended streams carry `actual_end_at`. A live stream has no end yet, and a
 * scheduled one hasn't started — for those we assume the broadcast covers the
 * window, which makes {@link coBroadcastSql} degrade to exactly the old
 * anchor-distance behaviour rather than refusing every not-yet-ended pair.
 * p50 broadcast length is ~3.1h and p95 ~8.4h, so a 6h assumption sits at the
 * right place: generous enough for a live collab in progress, tight enough
 * that it can't reach the host's *next* broadcast.
 */
const ASSUMED_BROADCAST_HOURS = 6;

/**
 * Effective end of a broadcast: its real end when known, otherwise
 * `start + ASSUMED_BROADCAST_HOURS`. Pass the raw `actual_end_at` column and
 * the stream's start anchor (`COALESCE(actual_start_at, scheduled_start_at,
 * created_at)`).
 */
export function effectiveStreamEndSql(
  actualEndAt: SQLWrapper,
  startAnchor: SQLWrapper,
): SQL<Date> {
  return sql<Date>`COALESCE(
    ${actualEndAt},
    ${startAnchor} + ${sql.raw(`INTERVAL '${ASSUMED_BROADCAST_HOURS} hours'`)}
  )`;
}

/**
 * True when two streams were genuinely broadcasting *together* — the
 * predicate every query that reads co-broadcast as a COLLABORATION signal
 * must use.
 *
 * Two conjuncts, and both are load-bearing:
 *
 *   1. **Interval overlap.** `[startA, endA)` must intersect `[startB, endB)`.
 *      This is the half that was missing. Anchor distance alone reads "these
 *      two started within 6h of each other", which is also true of a talent's
 *      *next, unrelated* broadcast: 如月れん's APEX collab ran 07:02–09:09 and
 *      her Street Fighter mirror started at 10:35 — 3.5h apart by start
 *      anchor, so it passed the window, joined the just-finished collab event,
 *      and rendered セナ + はなび as "feat." chips on a stream they had nothing
 *      to do with. With real end times in hand there is no ambiguity: the
 *      broadcasts did not coexist, so they are not a collab.
 *
 *      Worse, event membership is permanent (`stream_event_stream` PK on
 *      stream_id, no DELETE) and every attach pass chains off existing
 *      members, so each 6h hop extends the event's reach by another 6h. That
 *      ratchet is how one "Collab event (2026-06-09)" came to span 1457 days
 *      and glue a 2024 Minecraft stream to a 2026 Overwatch one.
 *
 *   2. **The ±6h window** ({@link CO_BROADCAST_WINDOW_SECONDS}), kept so this
 *      predicate is a strict *tightening* of the anchor check it replaces.
 *      Overlap alone would be slightly wider at the edges: a 12h marathon
 *      overlaps a broadcast that started 9h after it did, which the window
 *      rejects today. Keeping both means this change can only ever remove
 *      false pairs, never introduce new ones.
 *
 * Callers pass each side's start anchor and effective end (see
 * {@link effectiveStreamEndSql}); materialising those in a CTE keeps the call
 * sites readable.
 */
export function coBroadcastSql(
  aStart: SQLWrapper,
  aEnd: SQLWrapper,
  bStart: SQLWrapper,
  bEnd: SQLWrapper,
): SQL<boolean> {
  return sql<boolean>`(
    ${aStart} < ${bEnd}
    AND ${bStart} < ${aEnd}
    AND ABS(EXTRACT(EPOCH FROM (${aStart} - ${bStart}))) <= ${CO_BROADCAST_WINDOW_SECONDS}
  )`;
}

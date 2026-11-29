/**
 * DB-aware event-grouping logic. Sits on top of event-detection.ts (pure)
 * and the streamEvent + streamEventStream tables.
 *
 * Two entry points:
 *
 *   tryGroupStreamByHashtag(dbi, stream) — called from classifyStreamsTick
 *     after a stream's classification + collaborators land. Cheap: extracts
 *     hashtags from the title, does at most one peer-lookup query, attaches
 *     to an existing event or creates one.
 *
 *   sweepCollabOverlapEvents(dbi) — called periodically (or by the
 *     detect-events CLI). Compares pairs of live streams; any two that share
 *     ≥2 verified collaborator channels become (or join) a collab_overlap
 *     event. Bounded by current live count, which is normally <50.
 *
 * Design notes:
 *   - A stream belongs to AT MOST one event (PK on stream_event_stream.stream_id).
 *     If hashtag detection fires first, collab_overlap won't override.
 *   - Event timing (starts_at/ends_at) is recomputed from participant streams
 *     each time we attach a new one. Keeps the row honest without a trigger.
 *   - The 24h "peer window" for hashtag detection is intentionally generous
 *     so a delayed VOD upload still joins the parent live event.
 */
import { sql, eq, and, ne, gt, desc, type SQLWrapper } from 'drizzle-orm';
import {
  bracketLabelToEventKey,
  buildEventSlug,
  channel,
  coBroadcastSql,
  collabSizedEventSql,
  effectiveStreamEndSql,
  extractBracketLabels,
  extractEventTags,
  SqlExecutor,
  stream,
  streamEvent,
  streamEventStream,
} from '@tsukimi/db';
import { log } from './log';
import type { WorkerDb } from '../lib/db';
import {isNativeCollaboratorMaintenance,type NativeCollaboratorMaintenanceStore} from './collaborator-maintenance-store';

/** Default peer window for the in-classifier path. The detect-events CLI
 * overrides this with a larger value for archive backfills, where the same
 * tournament hashtag can span many days/weeks of broadcasts. */
export const DEFAULT_PEER_WINDOW_HOURS = 24;
/** Minimum distinct channels (including this one) to promote a tag to an event. */
export const MIN_DISTINCT_CHANNELS = 2;
/**
 * Reject a candidate event if a single channel contributes more than this
 * fraction of the participating streams. Catches cases like a streamer who
 * tags their own streams with their name — even if a fan/guest stream once
 * uses the same tag, the host's archive shouldn't drag the false event into
 * existence. Tournaments distribute participants across many channels, so
 * 70% is a comfortable ceiling for legitimate events.
 */
export const MAX_HOST_DOMINANCE = 0.7;
/**
 * For collab_overlap: how many channels need to appear in both streams'
 * "graph" (host channel ∪ verified collaborator channels) to trigger a group.
 *
 * Including the host on each side is what makes 2-way duo collabs detectable:
 * when A and B each mention only the other, the symmetric-difference of their
 * raw collaborator lists is empty, but their graphs {A,B} and {B,A} overlap
 * by 2. For 3+ way collabs the host inclusion adds the same amount of slack
 * on both sides, so the existing tournament cases still group correctly.
 */
export const MIN_SHARED_COLLABORATORS = 2;
/**
 * Bound peer scans so a noisy day doesn't blow up the query. The scans below
 * pair this with a title prefilter + ORDER BY so the slice is both meaningful
 * and deterministic — see `titleTagPrefilterPattern`.
 */
export const PEER_SCAN_LIMIT = 1000;
/** Distinct channels sharing a bracket label before it anchors an event. */
export const MIN_BRACKET_DISTINCT_CHANNELS = 3;
/** event_tag namespace for bracket-anchored events; keeps them from colliding
 * with a hashtag event that happens to share the normalized key. */
export const BRACKET_TAG_PREFIX = 'bkt:';

interface StreamRowForGrouping {
  id: string;
  channelId: string;
  title: string;
  scheduledStartAt: Date | null;
  actualStartAt: Date | null;
  actualEndAt: Date | null;
  status: 'scheduled' | 'live' | 'ended';
  createdAt: Date;
}

/**
 * Tags a streamer is likely using as a self-brand rather than an event
 * anchor. Built per-call from the host's display_name + aliases — a
 * tournament that legitimately matches the host's name (vanishingly rare)
 * still won't form an event, which is the right tradeoff.
 */
export function isHostSelfTag(
  tag: string,
  hostDisplayName: string | null,
  hostAliases: string[] | null,
): boolean {
  const cleanedTag = tag.trim().toLowerCase();
  if (!cleanedTag) return false;
  const candidates = new Set<string>();
  const addNameForm = (raw: string) => {
    const lower = raw.toLowerCase();
    // Full form + each whitespace/slash-separated token, so #龍巻ちせ matches
    // "龍巻ちせ / Tatsumaki Chise".
    candidates.add(lower);
    for (const piece of lower.split(/[\s/]+/)) {
      const trimmed = piece.trim();
      if (trimmed.length >= 3) candidates.add(trimmed);
    }
    // Space-stripped concatenation, so a mashed-together self-brand hashtag
    // matches a spaced display name: #RemiaAotsuki vs "Remia Aotsuki".
    // Brand suffixes in brackets/parens (【VSPO! EN】, (holo), [NIJI]) are
    // dropped first — the hashtag never includes them — before collapsing the
    // remaining name to a single token.
    const collapsed = lower
      .replace(/[【（(\[].*?[】）)\]]/g, ' ')
      .replace(/[^0-9a-z぀-ヿ㐀-鿿豈-﫿]/g, '');
    if (collapsed.length >= 3) candidates.add(collapsed);
  };
  if (hostDisplayName) addNameForm(hostDisplayName);
  if (hostAliases) {
    for (const a of hostAliases) {
      const t = a.trim().toLowerCase();
      if (t.length >= 3) candidates.add(t);
      addNameForm(a);
    }
  }
  return candidates.has(cleanedTag);
}

/**
 * ILIKE pattern that prefilters the HASHTAG peer scan down to titles that
 * could carry `tag`.
 *
 * Both peer scans apply their real (JS) test only AFTER the query returns, so
 * the SQL side must be a strict SUPERSET of that test — a prefilter that is
 * not a superset silently DROPS genuine peers, which looks identical to "no
 * peers exist". Superset holds here because `extractEventTags` captures a
 * CONTIGUOUS run of title characters, so any title yielding `tag` contains it
 * verbatim; ILIKE is case-insensitive while the JS `includes` is not, which
 * only widens the match further. A tag may contain `_`, which is a LIKE
 * wildcard — also widening. `%` and `\` cannot occur (the tag regex admits
 * only letters/digits/`_`/`-`/`.`), so no pattern escaping is needed.
 */
export function titleTagPrefilterPattern(tag: string): string {
  return `%${tag}%`;
}

/**
 * ILIKE pattern that prefilters the BRACKET peer scan down to titles that
 * could normalize to `key`.
 *
 * Unlike a hashtag, a bracket key is not a substring of the title: it is built
 * by DELETING characters from the label (`normalizeEventLabel` drops
 * everything outside 0-9a-z + CJK, a leading 第N回 ordinal and a trailing digit
 * run; `bracketLabelToEventKey` blanks the game name first). Deletions only,
 * so the key is a SUBSEQUENCE of the lowercased title — 【V.C.R RUST】 keys to
 * "vcr" with no contiguous "vcr" anywhere in the title. Interleaving `%`
 * between the characters matches exactly that, keeping the prefilter a
 * superset. Normalized keys contain no LIKE metacharacters by construction.
 */
export function bracketKeyPrefilterPattern(key: string): string {
  return `%${[...key].join('%')}%`;
}

/**
 * Bracket-open characters `extractBracketLabels` looks for, as a Postgres
 * regex class. A title carrying none of them can never yield a bracket label,
 * so it can never be a bracket peer — another superset-safe way to narrow the
 * scan, which matters because a short latin key ("vcr") interleaved with `%`
 * is barely selective on its own.
 */
const BRACKET_OPEN_CLASS = '[【〖「『［◤]';

interface GroupingResult {
  eventId: string;
  method: 'hashtag' | 'collab_overlap' | 'bracket';
  reason: string;
  /** True if this call CREATED a new event (vs. attaching to an existing one). */
  created: boolean;
}

/**
 * Try to attach `target` to a hashtag-anchored event. Returns null if no
 * suitable event exists or could be formed. Idempotent: if the stream is
 * already attached to ANY event, we leave it alone.
 *
 * `peerWindowHours` defaults to 24 (real-time path). The backfill CLI passes
 * a much larger value so historical streams from the same tournament still
 * find each other.
 */
export async function tryGroupStreamByHashtag(
  dbi: WorkerDb,
  target: StreamRowForGrouping,
  peerWindowHours: number = DEFAULT_PEER_WINDOW_HOURS,
): Promise<GroupingResult | null> {
  // Already grouped? Don't override.
  const existing = await dbi
    .select({ eventId: streamEventStream.eventId })
    .from(streamEventStream)
    .where(eq(streamEventStream.streamId, target.id))
    .limit(1);
  if (existing.length > 0) return null;

  const allTags = extractEventTags(target.title);
  if (allTags.length === 0) return null;

  // Look up the host's display name + aliases once — used to filter
  // self-brand tags (e.g. #龍巻ちせ on 龍巻ちせ's own streams) so we don't
  // promote an archive of self-tagged streams into a fake event.
  const [host] = await dbi
    .select({ displayName: channel.displayName, aliases: channel.aliases })
    .from(channel)
    .where(eq(channel.id, target.channelId))
    .limit(1);
  const tags = allTags.filter(
    (t) => !isHostSelfTag(t, host?.displayName ?? null, host?.aliases ?? null),
  );
  if (tags.length === 0) return null;

  for (const tag of tags) {
    // 1. Is there already an event with this tag? Just attach.
    const [hit] = await dbi
      .select({ id: streamEvent.id })
      .from(streamEvent)
      .where(eq(streamEvent.eventTag, tag))
      .limit(1);

    if (hit) {
      // Host-dominance recheck. The creation path (step 3 below) rejects a
      // self-brand tag when one channel contributes >MAX_HOST_DOMINANCE of the
      // matching streams, but that check ran only ONCE, on the small seed set.
      // Without re-checking here, a tag that squeaked past creation (e.g. a
      // seed of a few host streams + one guest) grows unbounded: every later
      // host stream just attaches via this fast path. #RemiaAotsuki became a
      // 655-stream / 31-channel mega-event this way (458 self-attaches). If
      // adding this stream would push the target's own channel over the
      // dominance ceiling, treat the tag as self-brand and skip.
      const distRows = (await dbi.execute(sql`
        SELECT
          count(*)::int AS total,
          count(*) FILTER (WHERE s.channel_id = ${target.channelId})::int AS "fromHost"
        FROM stream_event_stream ses
        JOIN stream s ON s.id = ses.stream_id
        WHERE ses.event_id = ${hit.id}
      `)) as Array<{ total: number; fromHost: number }>;
      const total = distRows[0]?.total ?? 0;
      const fromHost = distRows[0]?.fromHost ?? 0;
      if (total > 0 && (fromHost + 1) / (total + 1) > MAX_HOST_DOMINANCE) {
        log.debug('group: skipping host-dominated hashtag attach', {
          tag,
          eventId: hit.id,
          fromHost,
          total,
        });
        continue;
      }
      await attachStreamToEvent(dbi, hit.id, target.id, `hashtag:${tag}`);
      await recomputeEventTiming(dbi, hit.id);
      return { eventId: hit.id, method: 'hashtag', reason: `existing:${tag}`, created: false };
    }

    // 2. Are there peer streams from DIFFERENT channels with this tag in the
    //    last peerWindowHours? Pull matching streams once, then re-check in JS —
    //    we don't have a hashtag-text index, so this scans rows.
    //
    //    The ILIKE prefilter is what makes PEER_SCAN_LIMIT meaningful. Postgres
    //    applies the LIMIT before we ever see a row, so without it the backfill
    //    CLI's 5-year window (BACKFILL_PEER_WINDOW_HOURS) matches essentially
    //    the whole stream table and the 1000 rows returned are whatever the
    //    sequential scan happened to touch first: a tag whose peers aired last
    //    year finds none of them and is silently skipped, reported as
    //    "created: 0" rather than "the scan was blind". ORDER BY makes the
    //    slice deterministic (and newest-first) for the case where it does bind.
    //    `titleTagPrefilterPattern` is only a SUPERSET of the JS filter below,
    //    which stays the authoritative check — see that helper for why it must
    //    never become narrower.
    const since = new Date(Date.now() - peerWindowHours * 3600 * 1000);
    const candidates: StreamRowForGrouping[] = await dbi
      .select({
        id: stream.id,
        channelId: stream.channelId,
        title: stream.title,
        scheduledStartAt: stream.scheduledStartAt,
        actualStartAt: stream.actualStartAt,
        actualEndAt: stream.actualEndAt,
        status: stream.status,
        createdAt: stream.createdAt,
      })
      .from(stream)
      .where(
        and(
          gt(stream.createdAt, since),
          ne(stream.id, target.id),
          ne(stream.channelId, target.channelId),
          sql`${stream.title} ILIKE ${titleTagPrefilterPattern(tag)}`,
        ),
      )
      .orderBy(desc(stream.createdAt))
      .limit(PEER_SCAN_LIMIT);

    const peers = candidates.filter((c) => extractEventTags(c.title).includes(tag));
    const channelCounts = new Map<string, number>();
    channelCounts.set(target.channelId, 1);
    for (const p of peers) {
      channelCounts.set(p.channelId, (channelCounts.get(p.channelId) ?? 0) + 1);
    }
    if (channelCounts.size < MIN_DISTINCT_CHANNELS) continue;

    // Channel-concentration check — if one channel produced >MAX_HOST_DOMINANCE
    // of the streams matching this tag, treat it as a self-brand and skip.
    const totalStreams = peers.length + 1;
    let maxFromOne = 0;
    for (const n of channelCounts.values()) maxFromOne = Math.max(maxFromOne, n);
    if (maxFromOne / totalStreams > MAX_HOST_DOMINANCE) continue;

    // 3. Promote: create a new event, attach target + all peers.
    const eventId = await createEventForHashtag(dbi, tag, target);
    await attachStreamToEvent(dbi, eventId, target.id, `hashtag:${tag}`);
    for (const peer of peers) {
      await attachStreamToEvent(dbi, eventId, peer.id, `hashtag:${tag}`);
    }
    await recomputeEventTiming(dbi, eventId);
    return { eventId, method: 'hashtag', reason: `new:${tag}`, created: true };
  }

  return null;
}

/** Raw candidate row for the bracket peer scan (subset of stream + its game). */
interface BracketPeerRow {
  id: string;
  channelId: string;
  title: string;
  gameCanonical: string | null;
}

/**
 * Try to attach `target` to a BRACKET-anchored event. Many organized
 * multi-streamer events (VCR RUST, ○○杯) are written as a bracketed headline
 * label — 【VCR RUST】 — rather than a #hashtag, so `tryGroupStreamByHashtag`
 * never sees them. This mirrors that function but keys on the normalized
 * bracket label (game name stripped, see `bracketLabelToEventKey`).
 *
 * Guard rails, because a bracket label is far noisier than a hashtag:
 *   - The game is stripped first, so a bare 【Rust】/【APEX】 game tag yields
 *     no key and can't anchor an event.
 *   - Org branding and generic event-words are rejected in the key builder.
 *   - The host's own name is rejected via `isHostSelfTag`.
 *   - Promotion requires ≥MIN_BRACKET_DISTINCT_CHANNELS distinct channels
 *     sharing the key in-window — a single channel's label can never form one.
 *   - The attach-to-existing path re-applies the host-dominance ceiling.
 *
 * Bracket events are large by nature (tournaments, servers), so the web layer
 * treats them as co-participation, not collaboration — see
 * COLLAB_EVENT_MAX_CHANNELS.
 */
export async function tryGroupStreamByBracketLabel(
  dbi: WorkerDb,
  target: StreamRowForGrouping,
  gameCanonical: string | null,
  peerWindowHours: number = DEFAULT_PEER_WINDOW_HOURS,
): Promise<GroupingResult | null> {
  const existing = await dbi
    .select({ eventId: streamEventStream.eventId })
    .from(streamEventStream)
    .where(eq(streamEventStream.streamId, target.id))
    .limit(1);
  if (existing.length > 0) return null;

  const labels = extractBracketLabels(target.title);
  if (labels.length === 0) return null;

  const [host] = await dbi
    .select({ displayName: channel.displayName, aliases: channel.aliases })
    .from(channel)
    .where(eq(channel.id, target.channelId))
    .limit(1);

  // Map each surviving key → the raw label that produced it (used as the
  // event's human title). First writer wins.
  const keyToRaw = new Map<string, string>();
  for (const label of labels) {
    const key = bracketLabelToEventKey(label, gameCanonical);
    if (!key) continue;
    if (isHostSelfTag(key, host?.displayName ?? null, host?.aliases ?? null)) continue;
    if (!keyToRaw.has(key)) keyToRaw.set(key, label);
  }
  if (keyToRaw.size === 0) return null;

  for (const [key, rawLabel] of keyToRaw) {
    const eventTag = BRACKET_TAG_PREFIX + key;

    // Existing bracket event with this key? Attach — with the same
    // host-dominance recheck the hashtag path uses (a self-brand bracket
    // label shouldn't accrete one channel's back-catalog unbounded).
    const [hit] = await dbi
      .select({ id: streamEvent.id })
      .from(streamEvent)
      .where(eq(streamEvent.eventTag, eventTag))
      .limit(1);
    if (hit) {
      const distRows = (await dbi.execute(sql`
        SELECT
          count(*)::int AS total,
          count(*) FILTER (WHERE s.channel_id = ${target.channelId})::int AS "fromHost"
        FROM stream_event_stream ses
        JOIN stream s ON s.id = ses.stream_id
        WHERE ses.event_id = ${hit.id}
      `)) as Array<{ total: number; fromHost: number }>;
      const total = distRows[0]?.total ?? 0;
      const fromHost = distRows[0]?.fromHost ?? 0;
      if (total > 0 && (fromHost + 1) / (total + 1) > MAX_HOST_DOMINANCE) {
        continue;
      }
      await attachStreamToEvent(dbi, hit.id, target.id, `bracket:${key}`);
      await recomputeEventTiming(dbi, hit.id);
      return { eventId: hit.id, method: 'bracket', reason: `existing:${key}`, created: false };
    }

    // Peer scan: recent streams from OTHER channels whose OWN bracket label
    // (stripped against their OWN classified game) normalizes to the same key.
    // Pass the cursor as an ISO string + explicit cast: postgres-js/drizzle's
    // raw `execute(sql`…`)` can't bind a Date object as a parameter (unlike the
    // query builder, which the hashtag path uses). See detect-events.ts.
    //
    // Two SQL prefilters, both strict SUPERSETS of the JS re-check below (see
    // `bracketKeyPrefilterPattern`), so PEER_SCAN_LIMIT + ORDER BY slice rows
    // that CAN match rather than an arbitrary prefix of the table. This path
    // needs MIN_BRACKET_DISTINCT_CHANNELS distinct channels, so a blind slice
    // fails it even more often than the hashtag path's floor of 2.
    const since = new Date(Date.now() - peerWindowHours * 3600 * 1000).toISOString();
    const candidateRows = (await dbi.execute(sql`
      SELECT s.id,
             s.channel_id     AS "channelId",
             s.title,
             sc.game_canonical AS "gameCanonical"
      FROM stream s
      LEFT JOIN stream_classification sc ON sc.stream_id = s.id
      WHERE s.created_at > ${since}::timestamptz
        AND s.id != ${target.id}
        AND s.channel_id != ${target.channelId}
        AND s.is_hidden = false
        AND s.title ~ ${BRACKET_OPEN_CLASS}
        AND s.title ILIKE ${bracketKeyPrefilterPattern(key)}
      ORDER BY s.created_at DESC
      LIMIT ${PEER_SCAN_LIMIT}
    `)) as unknown as BracketPeerRow[];

    const peers = candidateRows.filter((c) =>
      extractBracketLabels(c.title).some(
        (l) => bracketLabelToEventKey(l, c.gameCanonical ?? null) === key,
      ),
    );

    const channelSet = new Set<string>([target.channelId, ...peers.map((p) => p.channelId)]);
    if (channelSet.size < MIN_BRACKET_DISTINCT_CHANNELS) continue;

    const eventId = await createBracketEvent(dbi, key, rawLabel, target);
    await attachStreamToEvent(dbi, eventId, target.id, `bracket:${key}`);
    for (const peer of peers) {
      await attachStreamToEvent(dbi, eventId, peer.id, `bracket:${key}`);
    }
    await recomputeEventTiming(dbi, eventId);
    return { eventId, method: 'bracket', reason: `new:${key}`, created: true };
  }

  return null;
}

/** An LLM eventName may only join a stream to an event whose deterministic
 * (hashtag/bracket) membership already reaches this many distinct channels —
 * it never seeds one. Bracket events are created at >=3, so this floor is
 * always met by construction; it's an explicit belt-and-suspenders guard. */
export const MIN_EVENT_CHANNELS_FOR_LLM_ATTACH = 2;

/**
 * ATTACH-ONLY grouping via the LLM-extracted `eventName`. Closes the recall
 * gap where a participant names the event in prose but writes no #hashtag or
 * 【bracket】 label (so `tryGroupStreamByHashtag`/`ByBracketLabel` miss them).
 *
 * Deliberately CANNOT create an event — it only joins a straggler to one a
 * deterministic anchor already established (same normalized key, in the shared
 * bracket namespace). This is the safety crux: a "real-but-wrong" verbatim
 * span (a sponsor campaign tag, a same-day org ritual) has no deterministic
 * anchor, so it can never seed a junk event or promote co-members to teammate
 * chips. The caller must have already (a) confirmed the label is not a
 * watchalong and (b) verified it appears verbatim in the text.
 */
export async function tryAttachStreamByEventName(
  dbi: WorkerDb,
  target: StreamRowForGrouping,
  eventName: string,
  gameCanonical: string | null,
): Promise<GroupingResult | null> {
  const existing = await dbi
    .select({ eventId: streamEventStream.eventId })
    .from(streamEventStream)
    .where(eq(streamEventStream.streamId, target.id))
    .limit(1);
  if (existing.length > 0) return null;

  // ONE shared normalizer with the bracket path — same game-strip, same key
  // namespace — so an LLM "VCR RUST" lands on the exact key ("vcr") the
  // bracket anchor produced and the event never fragments.
  const key = bracketLabelToEventKey(eventName, gameCanonical);
  if (!key) return null;

  const [host] = await dbi
    .select({ displayName: channel.displayName, aliases: channel.aliases })
    .from(channel)
    .where(eq(channel.id, target.channelId))
    .limit(1);
  if (isHostSelfTag(key, host?.displayName ?? null, host?.aliases ?? null)) return null;

  const [hit] = await dbi
    .select({ id: streamEvent.id })
    .from(streamEvent)
    .where(eq(streamEvent.eventTag, BRACKET_TAG_PREFIX + key))
    .limit(1);
  if (!hit) return null; // attach-only: no existing anchor → do nothing.

  const distRows = (await dbi.execute(sql`
    SELECT count(DISTINCT s.channel_id)::int AS channels,
           count(*)::int                     AS total,
           count(*) FILTER (WHERE s.channel_id = ${target.channelId})::int AS "fromHost"
    FROM stream_event_stream ses
    JOIN stream s ON s.id = ses.stream_id
    WHERE ses.event_id = ${hit.id}
  `)) as Array<{ channels: number; total: number; fromHost: number }>;
  const channels = distRows[0]?.channels ?? 0;
  const total = distRows[0]?.total ?? 0;
  const fromHost = distRows[0]?.fromHost ?? 0;
  if (channels < MIN_EVENT_CHANNELS_FOR_LLM_ATTACH) return null;
  if (total > 0 && (fromHost + 1) / (total + 1) > MAX_HOST_DOMINANCE) return null;

  await attachStreamToEvent(dbi, hit.id, target.id, `eventname:${key}`);
  await recomputeEventTiming(dbi, hit.id);
  return { eventId: hit.id, method: 'bracket', reason: `eventname:${key}`, created: false };
}

/**
 * Per-stream version of `attachOrphansToExistingEvents`. Called from the
 * classifier tick right after `tryGroupStreamByHashtag` so a freshly-classified
 * stream can join an existing event on the same tick its collaborators land,
 * without waiting for the next periodic sweep.
 *
 * Returns the matched event (highest shared-count, ties broken by event_id),
 * or null if nothing clears MIN_SHARED_COLLABORATORS.
 */
export async function tryAttachStreamToExistingEvent(
  dbi: WorkerDb,
  streamId: string,
): Promise<GroupingResult | null> {
  // Already grouped? Don't override.
  const existing = await dbi
    .select({ eventId: streamEventStream.eventId })
    .from(streamEventStream)
    .where(eq(streamEventStream.streamId, streamId))
    .limit(1);
  if (existing.length > 0) return null;

  const rows = (await dbi.execute(sql`
    WITH stream_collabs AS (
      SELECT sc.matched_channel_id AS collab_channel,
             COALESCE(s.actual_start_at, s.scheduled_start_at, s.created_at) AS anchor_at,
             ${effectiveStreamEndSql(
               sql`s.actual_end_at`,
               sql`COALESCE(s.actual_start_at, s.scheduled_start_at, s.created_at)`,
             )} AS end_at
      FROM stream_collaborator sc
      JOIN stream s ON s.id = sc.stream_id
      WHERE sc.stream_id = ${streamId}::uuid
        AND sc.matched_channel_id IS NOT NULL
        AND sc.review_status = 'approved'
    ),
    -- Only chain off COLLAB-sized events, exactly as the two sweep passes do
    -- (attachOrphansToExistingEvents / attachReverseNamedOrphans). This is the
    -- classify-time twin of that chaining and it writes the SAME row, so
    -- leaving it ungated let a two-person collab get swallowed by whatever
    -- 30-channel tournament happened to contain 2 of its collaborators — and
    -- that is UNRECOVERABLE: stream_event_stream.stream_id is a PK, every
    -- attach is onConflictDoNothing, and nothing in the repo ever deletes from
    -- that table. First writer wins forever, so the genuine collab event can
    -- never form and the watch page renders the large-event badge instead of
    -- the two "feat." chips. See COLLAB_EVENT_MAX_CHANNELS in @tsukimi/db.
    event_sizes AS (
      SELECT ses.event_id, COUNT(DISTINCT ms.channel_id) AS nch
      FROM stream_event_stream ses
      JOIN stream ms ON ms.id = ses.stream_id
      JOIN stream_event e ON e.id = ses.event_id
      WHERE e.ends_at IS NULL
      GROUP BY ses.event_id
    ),
    -- Member STREAMS with their broadcast windows. A shared collaborator
    -- only counts when that channel's stream in the event actually
    -- co-broadcast with this one — the same gate the sweep
    -- (attachOrphansToExistingEvents) carries. Without it the classifier
    -- reaching an old archive pulled it into whatever open event its
    -- collaborators were in now (a 2020 Among Us stream joined a 2026 APEX
    -- trio), permanently, since membership is first-writer-wins.
    event_member_streams AS (
      SELECT ses.event_id, ms.channel_id,
             COALESCE(ms.actual_start_at, ms.scheduled_start_at, ms.created_at) AS anchor_at,
             ${effectiveStreamEndSql(
               sql`ms.actual_end_at`,
               sql`COALESCE(ms.actual_start_at, ms.scheduled_start_at, ms.created_at)`,
             )} AS end_at
      FROM stream_event_stream ses
      JOIN stream ms ON ms.id = ses.stream_id
      JOIN stream_event e ON e.id = ses.event_id
      JOIN event_sizes esz ON esz.event_id = ses.event_id
      WHERE e.ends_at IS NULL
        AND ${collabSizedEventSql(sql`esz.nch`)}
    )
    SELECT
      ems.event_id,
      COUNT(DISTINCT scol.collab_channel) AS shared
    FROM stream_collabs scol
    JOIN event_member_streams ems ON ems.channel_id = scol.collab_channel
    WHERE ${coBroadcastSql(
      sql`scol.anchor_at`,
      sql`scol.end_at`,
      sql`ems.anchor_at`,
      sql`ems.end_at`,
    )}
    GROUP BY ems.event_id
    HAVING COUNT(DISTINCT scol.collab_channel) >= ${MIN_SHARED_COLLABORATORS}
    ORDER BY shared DESC, ems.event_id
    LIMIT 1
  `)) as Array<{ event_id: string; shared: number | string }>;

  if (rows.length === 0) return null;
  const r = rows[0]!;
  await attachStreamToEvent(
    dbi,
    r.event_id,
    streamId,
    `collab_overlap_existing:${r.shared}_shared`,
  );
  await recomputeEventTiming(dbi, r.event_id);
  return {
    eventId: r.event_id,
    method: 'collab_overlap',
    reason: `existing:${r.shared}_shared`,
    created: false,
  };
}

/**
 * Sweep live + currently-scheduled streams for collab_overlap matches.
 * Quadratic in candidate count, but N is normally <300 so the pair check is
 * cheap. Runs idempotently — streams already in an event are skipped.
 *
 * Scheduled streams qualify because tournaments often pre-schedule every
 * participant's POV hours in advance: by the time they go live, we want the
 * group to already exist so the homepage event card collects them on day-one
 * rather than only catching them post-broadcast.
 *
 * Returns the number of streams that got grouped this sweep.
 */
export async function sweepCollabOverlapEvents(dbi: WorkerDb | NativeCollaboratorMaintenanceStore): Promise<number> {
  if (isNativeCollaboratorMaintenance(dbi)) return dbi.sweepCollabOverlapEvents();
  // Pull live + scheduled streams that don't yet belong to ANY event, with
  // each stream's "collab graph" inlined as a text[] column: host channel ∪
  // verified collaborator channel IDs. Including the host on both sides is
  // what lets a duo (each POV names only the other) clear the threshold —
  // see MIN_SHARED_COLLABORATORS for the math.
  const rows = (await dbi.execute(sql`
    SELECT
      s.id,
      s.channel_id,
      s.title,
      s.scheduled_start_at,
      s.actual_start_at,
      s.actual_end_at,
      s.status,
      s.created_at,
      (
        ARRAY[s.channel_id] ||
        COALESCE(
          ARRAY_AGG(sc.matched_channel_id ORDER BY sc.matched_channel_id)
            FILTER (
              WHERE sc.matched_channel_id IS NOT NULL
                AND sc.matched_channel_id <> s.channel_id
                AND sc.review_status = 'approved'
            ),
          ARRAY[]::uuid[]
        )
      ) AS graph_channels
    FROM stream s
    LEFT JOIN stream_collaborator sc ON sc.stream_id = s.id
    LEFT JOIN stream_event_stream ses ON ses.stream_id = s.id
    WHERE s.status IN ('live', 'scheduled')
      AND s.is_hidden = false
      AND ses.stream_id IS NULL
    GROUP BY s.id
  `)) as Array<{
    id: string;
    channel_id: string;
    title: string;
    // Raw `dbi.execute(sql\`...\`)` returns timestamptz columns as ISO
    // strings (postgres-js bypasses Drizzle's column-level type mapping),
    // not Date objects. Typing the field as `string | null` and coercing
    // at the call sites below avoids the pre-existing
    // `anchor.getUTCFullYear is not a function` bug that fires whenever
    // this sweep tries to slug a new event off a scheduled start time.
    scheduled_start_at: string | null;
    actual_start_at: string | null;
    actual_end_at: string | null;
    status: 'scheduled' | 'live' | 'ended';
    created_at: string;
    graph_channels: string[];
  }>;

  if (rows.length < 2) return 0;

  let grouped = 0;
  for (let i = 0; i < rows.length; i++) {
    const a = rows[i];
    if (!a) continue;
    // graph_channels always contains at least the host, so length < 2 means
    // "no verified collaborators" — can never clear the threshold no matter
    // who the pair is.
    if (a.graph_channels.length < MIN_SHARED_COLLABORATORS) continue;
    for (let j = i + 1; j < rows.length; j++) {
      const b = rows[j];
      if (!b) continue;
      if (b.graph_channels.length < MIN_SHARED_COLLABORATORS) continue;
      if (a.channel_id === b.channel_id) continue;
      const shared = intersectCount(a.graph_channels, b.graph_channels);
      if (shared < MIN_SHARED_COLLABORATORS) continue;

      // Either could already be in an event from this sweep — re-check.
      const eventA = await currentEventOf(dbi, a.id);
      const eventB = await currentEventOf(dbi, b.id);
      if (eventA && eventB) continue; // both grouped already (different sweep iter)

      const targetEvent =
        eventA ??
        eventB ??
        (await createCollabOverlapEvent(dbi, {
          id: a.id,
          channelId: a.channel_id,
          title: a.title,
          scheduledStartAt: a.scheduled_start_at ? new Date(a.scheduled_start_at) : null,
          actualStartAt: a.actual_start_at ? new Date(a.actual_start_at) : null,
          actualEndAt: a.actual_end_at ? new Date(a.actual_end_at) : null,
          status: a.status,
          createdAt: new Date(a.created_at),
        }));

      const reason = `collab_overlap:${shared}_shared`;
      if (!eventA) {
        await attachStreamToEvent(dbi, targetEvent, a.id, reason);
        grouped += 1;
      }
      if (!eventB) {
        await attachStreamToEvent(dbi, targetEvent, b.id, reason);
        grouped += 1;
      }
      await recomputeEventTiming(dbi, targetEvent);
    }
  }

  // Second pass: attach orphan streams to EXISTING events when their
  // collaborators overlap with that event's members. Catches cases like
  // 八雲べに's APEX collab — title has no event hashtag, but its
  // collaborators (胡桃のあ, 花芽なずな) are participants in the active
  // tournament event. The pair-wise check above can't see this, since one
  // side is already grouped.
  const attached = await attachOrphansToExistingEvents(dbi);
  grouped += attached;

  // Third pass: attach orphans named BY event members (reverse edges). The
  // forward pass above only sees channels the orphan itself names; this one
  // rescues a POV that carries no signal of its own (boilerplate description,
  // no event hashtag) but whose teammates list it as an approved collaborator.
  // 胡桃のあ's #ぶいすぽGG VALORANT POV is the canonical case — see the helper.
  const reverseAttached = await attachReverseNamedOrphans(dbi);
  grouped += reverseAttached;

  log.info('events: collab-overlap sweep done', {
    grouped,
    pairwise: grouped - attached - reverseAttached,
    attached,
    reverseAttached,
    scanned: rows.length,
  });
  return grouped;
}

/**
 * For each ungrouped live/scheduled stream, count how many of its verified
 * collaborator channels have streams attached to each existing event. If the
 * count clears MIN_SHARED_COLLABORATORS for some event, attach the orphan to
 * that event. Ties are broken by largest overlap, then most-recent event.
 *
 * A shared collaborator channel only counts when that channel's stream inside
 * the event actually CO-BROADCAST with the orphan (`coBroadcastSql`). This
 * pass used to carry no temporal predicate of any kind — it matched an orphan
 * against any open event whose member channels overlapped its collaborators,
 * however long ago those members had streamed. Combined with permanent event
 * membership that is how a 2024-05-18 Minecraft stream and a 2026-06-27
 * Overwatch stream ended up in one "collab event": each attach widened the
 * channel set, which let the next unrelated stream match, and so on.
 */
async function attachOrphansToExistingEvents(dbi: WorkerDb): Promise<number> {
  const rows = (await dbi.execute(sql`
    WITH orphan_collabs AS (
      SELECT s.id AS stream_id, sc.matched_channel_id AS collab_channel,
             COALESCE(s.actual_start_at, s.scheduled_start_at, s.created_at) AS anchor_at,
             ${effectiveStreamEndSql(
               sql`s.actual_end_at`,
               sql`COALESCE(s.actual_start_at, s.scheduled_start_at, s.created_at)`,
             )} AS end_at
      FROM stream s
      JOIN stream_collaborator sc ON sc.stream_id = s.id
      LEFT JOIN stream_event_stream ses ON ses.stream_id = s.id
      WHERE s.status IN ('live', 'scheduled')
        AND s.is_hidden = false
        AND ses.stream_id IS NULL
        AND sc.matched_channel_id IS NOT NULL
        AND sc.review_status = 'approved'
    ),
    -- Only chain off COLLAB-sized events. A large co-participation event
    -- (tournament / VCR server) isn't evidence two members collaborate, so
    -- it must not pull more orphans in — that's how the RemiaAotsuki
    -- mega-event ballooned. See COLLAB_EVENT_MAX_CHANNELS.
    event_sizes AS (
      SELECT ses.event_id, COUNT(DISTINCT ms.channel_id) AS nch
      FROM stream_event_stream ses
      JOIN stream ms ON ms.id = ses.stream_id
      JOIN stream_event e ON e.id = ses.event_id
      WHERE e.ends_at IS NULL
      GROUP BY ses.event_id
    ),
    -- Member STREAMS, not just member channels: the temporal gate below needs
    -- a broadcast window to compare the orphan against, and "this channel is
    -- in the event" carries no timestamp.
    event_member_streams AS (
      SELECT ses.event_id, ms.channel_id,
             COALESCE(ms.actual_start_at, ms.scheduled_start_at, ms.created_at) AS anchor_at,
             ${effectiveStreamEndSql(
               sql`ms.actual_end_at`,
               sql`COALESCE(ms.actual_start_at, ms.scheduled_start_at, ms.created_at)`,
             )} AS end_at
      FROM stream_event_stream ses
      JOIN stream ms ON ms.id = ses.stream_id
      JOIN stream_event e ON e.id = ses.event_id
      JOIN event_sizes esz ON esz.event_id = ses.event_id
      WHERE e.ends_at IS NULL
        AND ${collabSizedEventSql(sql`esz.nch`)}
    ),
    candidates AS (
      SELECT
        oc.stream_id,
        ems.event_id,
        COUNT(DISTINCT oc.collab_channel) AS shared
      FROM orphan_collabs oc
      JOIN event_member_streams ems ON ems.channel_id = oc.collab_channel
      WHERE ${coBroadcastSql(
        sql`oc.anchor_at`,
        sql`oc.end_at`,
        sql`ems.anchor_at`,
        sql`ems.end_at`,
      )}
      GROUP BY oc.stream_id, ems.event_id
      HAVING COUNT(DISTINCT oc.collab_channel) >= ${MIN_SHARED_COLLABORATORS}
    )
    SELECT DISTINCT ON (stream_id) stream_id, event_id, shared
    FROM candidates
    ORDER BY stream_id, shared DESC, event_id
  `)) as Array<{ stream_id: string; event_id: string; shared: number | string }>;

  let n = 0;
  for (const r of rows) {
    await attachStreamToEvent(
      dbi,
      r.event_id,
      r.stream_id,
      `collab_overlap_existing:${r.shared}_shared`,
    );
    await recomputeEventTiming(dbi, r.event_id);
    n += 1;
  }
  return n;
}

/**
 * Reverse of `attachOrphansToExistingEvents`. That pass walks FORWARD edges —
 * channels the orphan itself names. This one walks REVERSE edges: an ungrouped
 * live/scheduled stream whose HOST channel is named as an approved roster
 * collaborator by the members of an active event gets pulled into that event.
 *
 * Why it's needed: a tournament POV often carries no signal of its own. The
 * talent left a boilerplate description (no teammates listed) and the title
 * omits the event hashtag, so the LLM extraction, hashtag grouping, AND the
 * forward collab-overlap all come up empty — the stream has zero collaborator
 * rows and never joins the event. But its teammates DID name it: their streams
 * carry approved `stream_collaborator` rows pointing at this host's channel.
 *
 * Canonical case: 胡桃のあ's `8peN3R26xyc` VALORANT POV. Her description names
 * nobody and her title omits `#ぶいすぽGG`, yet four GG members (こかげ, ゆうひ,
 * ミミ, なずな) list 'のあ' as an approved collaborator. The forward reverse-
 * mention text-scan also misses her — the namers wrote a 2-char nickname below
 * the chip-token length floor, and their team lists trip the roster-footer
 * gate. Using the already-resolved approved edges sidesteps both problems.
 *
 * Guards against the team-roster-footer false positive (permanent sub-unit
 * footers where members name each other on every stream — the bug that chips
 * Toto onto Nazuna's solo mahjong stream). The discriminator is whether the
 * namer is genuinely collabing with the event cohort RIGHT NOW:
 *
 *   - A namer M only counts as TRUSTED when M's own approved collaborators
 *     overlap the event's member channels by ≥MIN_SHARED_COLLABORATORS. That
 *     is true for a real team list (こかげ names のあ AND つな/らむね/あかり, who
 *     are all live GG members) but false for a stale permanent footer (Toto's
 *     LVG footer names mates who aren't co-present in the event she tagged).
 *   - One trusted namer is then enough, which matters because in practice only
 *     ONE participant bothers to list the full roster — the rest carry just the
 *     event hashtag with zero extracted collaborators.
 *   - The namer's broadcast must genuinely CO-BROADCAST with the orphan
 *     (`coBroadcastSql` — overlapping windows, not merely starts within ±6h),
 *     so a stale mention from a non-overlapping broadcast can't pull an orphan
 *     in. This is the gate that was missing when 如月れん's Street Fighter
 *     mirror (10:35) joined the APEX collab event that had ended at 09:09 and
 *     inherited セナ + はなび as "feat." chips.
 *
 * No `stream_collaborator` rows are written — event membership alone is enough
 * for the watch page to surface the teammates via its same-event co-broadcast
 * source (Source B), keeping the orphan's own collaborator list honest.
 */
// Channel-level mentions do not identify a second broadcast by the same host.
// Keep explicit hashtag/bracket/forward-collab grouping separate: those paths
// have evidence on the target itself and may legitimately group restarts.
function noOtherHostBroadcastSql(eventId: SQLWrapper, streamId: SQLWrapper, channelId: SQLWrapper) {
  return sql`NOT EXISTS (
    SELECT 1 FROM stream_event_stream sibling_member
    JOIN stream sibling ON sibling.id = sibling_member.stream_id
    WHERE sibling_member.event_id = ${eventId}
      AND sibling.channel_id = ${channelId}
      AND sibling.id <> ${streamId}
  )`;
}

export async function attachReverseNamedOrphans(dbi: SqlExecutor | NativeCollaboratorMaintenanceStore): Promise<number> {
  if (isNativeCollaboratorMaintenance(dbi)) return dbi.attachReverseNamedOrphans();
  const rows = (await dbi.execute(sql`
    WITH orphans AS (
      SELECT s.id AS stream_id, s.channel_id,
             COALESCE(s.actual_start_at, s.scheduled_start_at, s.created_at) AS anchor_at,
             ${effectiveStreamEndSql(
               sql`s.actual_end_at`,
               sql`COALESCE(s.actual_start_at, s.scheduled_start_at, s.created_at)`,
             )} AS end_at
      FROM stream s
      LEFT JOIN stream_event_stream ses ON ses.stream_id = s.id
      WHERE s.status IN ('live', 'scheduled')
        AND s.is_hidden = false
        AND ses.stream_id IS NULL
    ),
    -- Restrict to COLLAB-sized events only. A large co-participation event
    -- (tournament / server) must not reverse-pull orphans in — membership
    -- there isn't a collaboration signal. See COLLAB_EVENT_MAX_CHANNELS.
    event_sizes AS (
      SELECT ses.event_id, COUNT(DISTINCT ms.channel_id) AS nch
      FROM stream_event_stream ses
      JOIN stream ms ON ms.id = ses.stream_id
      JOIN stream_event e ON e.id = ses.event_id
      WHERE e.ends_at IS NULL
      GROUP BY ses.event_id
    ),
    member_streams AS (
      SELECT ses.event_id,
             ses.stream_id,
             ms.channel_id,
             COALESCE(ms.actual_start_at, ms.scheduled_start_at, ms.created_at) AS anchor_at,
             ${effectiveStreamEndSql(
               sql`ms.actual_end_at`,
               sql`COALESCE(ms.actual_start_at, ms.scheduled_start_at, ms.created_at)`,
             )} AS end_at
      FROM stream_event_stream ses
      JOIN stream ms ON ms.id = ses.stream_id
      JOIN stream_event e ON e.id = ses.event_id
      JOIN event_sizes esz ON esz.event_id = ses.event_id
      WHERE e.ends_at IS NULL
        AND ${collabSizedEventSql(sql`esz.nch`)}
    ),
    event_channels AS (
      SELECT DISTINCT event_id, channel_id FROM member_streams
    ),
    -- A member stream is TRUSTED when its own approved collaborators overlap
    -- the event's membership by ≥MIN_SHARED_COLLABORATORS — i.e. it is really
    -- collabing with this cohort, not just carrying a permanent roster footer.
    trusted_members AS (
      SELECT ms.event_id, ms.stream_id, ms.channel_id, ms.anchor_at, ms.end_at
      FROM member_streams ms
      JOIN stream_collaborator sc
        ON sc.stream_id = ms.stream_id
       AND sc.review_status = 'approved'
       AND sc.matched_channel_id IS NOT NULL
      JOIN event_channels ec
        ON ec.event_id = ms.event_id
       AND ec.channel_id = sc.matched_channel_id
       AND ec.channel_id <> ms.channel_id
      GROUP BY ms.event_id, ms.stream_id, ms.channel_id, ms.anchor_at, ms.end_at
      HAVING COUNT(DISTINCT sc.matched_channel_id) >= ${MIN_SHARED_COLLABORATORS}
    ),
    candidates AS (
      SELECT
        o.stream_id,
        tm.event_id,
        COUNT(DISTINCT tm.channel_id) AS namers
      FROM orphans o
      JOIN stream_collaborator sc2
        ON sc2.matched_channel_id = o.channel_id
       AND sc2.review_status = 'approved'
      JOIN trusted_members tm
        ON tm.stream_id = sc2.stream_id
       AND tm.channel_id <> o.channel_id
       AND ${coBroadcastSql(
         sql`o.anchor_at`,
         sql`o.end_at`,
         sql`tm.anchor_at`,
         sql`tm.end_at`,
       )}
      WHERE ${noOtherHostBroadcastSql(sql`tm.event_id`, sql`o.stream_id`, sql`o.channel_id`)}
      GROUP BY o.stream_id, tm.event_id
    )
    SELECT DISTINCT ON (stream_id) stream_id, event_id, namers
    FROM candidates
    ORDER BY stream_id, namers DESC, event_id
  `)) as Array<{ stream_id: string; event_id: string; namers: number | string }>;

  let n = 0;
  for (const r of rows) {
    // Recheck at the write: a different broadcast can have joined the event
    // after the candidate SELECT (including an out-of-band reviewer repair).
    const attached = (await dbi.execute(sql`
      INSERT INTO stream_event_stream (event_id, stream_id, added_reason)
      SELECT e.id, target.id, ${`reverse_named:${r.namers}_trusted`}
      FROM stream_event e
      JOIN stream target ON target.id = ${r.stream_id}::uuid
      WHERE e.id = ${r.event_id}::uuid
        AND e.ends_at IS NULL
        AND target.status IN ('live', 'scheduled')
        AND target.is_hidden = false
        AND ${noOtherHostBroadcastSql(sql`e.id`, sql`target.id`, sql`target.channel_id`)}
      ON CONFLICT (stream_id) DO NOTHING
      RETURNING stream_id
    `)) as Array<{ stream_id: string }>;
    if (attached.length === 0) continue;
    await recomputeEventTiming(dbi, r.event_id);
    n += 1;
  }
  return n;
}

// ─────────────────────────────────────────────────────────────────────────────
// Internal helpers
// ─────────────────────────────────────────────────────────────────────────────

async function attachStreamToEvent(
  dbi: WorkerDb,
  eventId: string,
  streamId: string,
  reason: string,
): Promise<void> {
  await dbi
    .insert(streamEventStream)
    .values({ eventId, streamId, addedReason: reason })
    .onConflictDoNothing({ target: streamEventStream.streamId });
}

async function currentEventOf(dbi: WorkerDb, streamId: string): Promise<string | null> {
  const [row] = await dbi
    .select({ eventId: streamEventStream.eventId })
    .from(streamEventStream)
    .where(eq(streamEventStream.streamId, streamId))
    .limit(1);
  return row?.eventId ?? null;
}

async function createEventForHashtag(
  dbi: WorkerDb,
  tag: string,
  anchor: StreamRowForGrouping,
): Promise<string> {
  const startTime = anchor.actualStartAt ?? anchor.scheduledStartAt ?? anchor.createdAt;
  const slug = await uniqueSlug(dbi, buildEventSlug(tag, startTime));
  const [row] = await dbi
    .insert(streamEvent)
    .values({
      slug,
      title: tag,
      eventTag: tag,
      detectionMethod: 'hashtag',
      startsAt: startTime,
      endsAt: null,
    })
    .returning({ id: streamEvent.id });
  if (!row) throw new Error('createHashtagEvent: insert returned no row');
  return row.id;
}

async function createBracketEvent(
  dbi: WorkerDb,
  key: string,
  rawLabel: string,
  anchor: StreamRowForGrouping,
): Promise<string> {
  const startTime = anchor.actualStartAt ?? anchor.scheduledStartAt ?? anchor.createdAt;
  const slug = await uniqueSlug(dbi, buildEventSlug(key, startTime));
  const [row] = await dbi
    .insert(streamEvent)
    .values({
      slug,
      // Human title = the label as written (e.g. "VCR RUST"); the normalized
      // key lives in event_tag behind the bracket namespace.
      title: rawLabel,
      eventTag: BRACKET_TAG_PREFIX + key,
      detectionMethod: 'bracket',
      startsAt: startTime,
      endsAt: null,
    })
    .returning({ id: streamEvent.id });
  if (!row) throw new Error('createBracketEvent: insert returned no row');
  return row.id;
}

async function createCollabOverlapEvent(
  dbi: WorkerDb,
  anchor: StreamRowForGrouping,
): Promise<string> {
  const startTime = anchor.actualStartAt ?? anchor.scheduledStartAt ?? anchor.createdAt;
  const baseSlug = `collab-${anchor.id.slice(0, 8)}`;
  const slug = await uniqueSlug(dbi, buildEventSlug(baseSlug, startTime));
  const title = `Collab event (${startTime.toISOString().slice(0, 10)})`;
  const [row] = await dbi
    .insert(streamEvent)
    .values({
      slug,
      title,
      eventTag: null,
      detectionMethod: 'collab_overlap',
      startsAt: startTime,
      endsAt: null,
    })
    .returning({ id: streamEvent.id });
  if (!row) throw new Error('createCollabOverlapEvent: insert returned no row');
  return row.id;
}

/**
 * Recompute starts_at / ends_at from the event's current participant set.
 *
 * Shared with the reverse-mention linker (`link-reverse-mentions.ts`), which
 * attaches orphans to existing events and has to keep the same window honest;
 * it holds a plain `SqlExecutor`, hence the widened parameter type.
 */
export async function recomputeEventTiming(
  dbi: SqlExecutor | NativeCollaboratorMaintenanceStore,
  eventId: string,
): Promise<void> {
  if (isNativeCollaboratorMaintenance(dbi)) return dbi.recomputeEventTiming(eventId);
  // ends_at falls back through actual_end_at → scheduled_start_at →
  // created_at so an "ended" stream missing actual_end_at (YouTube
  // sometimes doesn't emit one — e.g. premiere abandoned, manual takedown)
  // doesn't trap the event in a permanently-active state. The
  // listActiveEvents read also gates on a live/scheduled participant
  // existing, so a misset ends_at can't keep an over event on the rail —
  // this is just data hygiene for downstream analytics.
  await dbi.execute(sql`
    UPDATE stream_event SET
      starts_at = subq.starts_at,
      ends_at   = subq.ends_at,
      updated_at = now()
    FROM (
      SELECT
        MIN(COALESCE(s.actual_start_at, s.scheduled_start_at, s.created_at)) AS starts_at,
        CASE WHEN BOOL_AND(s.status = 'ended')
          THEN MAX(COALESCE(s.actual_end_at, s.scheduled_start_at, s.created_at))
          ELSE NULL
        END AS ends_at
      FROM stream_event_stream ses
      JOIN stream s ON s.id = ses.stream_id
      WHERE ses.event_id = ${eventId}::uuid
    ) AS subq
    WHERE stream_event.id = ${eventId}::uuid
  `);
}

/**
 * Resolve a slug collision with a numeric suffix. Slug uniqueness is enforced
 * at the DB level — callers don't have to retry insert-on-conflict.
 */
async function uniqueSlug(dbi: WorkerDb, base: string): Promise<string> {
  const existing = await dbi
    .select({ slug: streamEvent.slug })
    .from(streamEvent)
    .where(sql`${streamEvent.slug} = ${base} OR ${streamEvent.slug} LIKE ${base + '-%'}`);
  if (existing.length === 0) return base;
  const taken = new Set(existing.map((r: { slug: string }) => r.slug));
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  // Pathological — fall back to a timestamp suffix; vanishingly rare.
  return `${base}-${Date.now()}`;
}

function intersectCount(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const set = new Set(a);
  let n = 0;
  for (const x of b) if (set.has(x)) n += 1;
  return n;
}

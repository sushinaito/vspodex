import { currentExternalBroadcastSql } from '@/lib/external-live/current-sql';
/**
 * "Ongoing event" detection for the home-page watch-together banner: which
 * `stream_event`s currently have two or more member channels live — with
 * team sub-events (tag + T1, T2, …) folded back into one umbrella group —
 * and the full candidate set (roster POVs + external guest temp pages) a
 * viewer could assemble into a multi-view for each. The banner rail applies
 * its own stricter display gate (≥4 members, routine-curated) on top; this
 * query stays broad because it doubles as the watch page's `?mv=` validator.
 *
 * One cachedQuery tagged `streams`, so the worker's revalidate POSTs keep
 * it fresh the same way the home feed buckets stay fresh — a go-live or
 * go-offline flips the banner within a tick, with the 30s revalidate as
 * the missed-webhook backstop.
 *
 * The callback runs its two reads SEQUENTIALLY on purpose. Parallel
 * queries inside a cachedQuery callback wedge Supavisor under cold-start
 * bursts (see memory: no_parallel_queries_in_cached_query / #809→#822).
 */
import {
  getDb,
  sql,
  stream,
  channel,
  channelPlatformLink,
  streamEvent,
  streamEventStream,
  eq,
  and,
  or,
  desc,
  asc,
  visibleStream,
  externalSlotSql,
} from '@tsukimi/db';
import { cachedQuery } from '@/lib/cached-query';
import { attachSiblingEventIds, foldEventGroups } from '@/lib/events/fold';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1OngoingEventStore } from '@/lib/events/d1-ongoing-store';
import type { ExternalCollaboratorCandidate } from '@/lib/streams/multi-view-suggest';

/** A live roster POV inside an ongoing event. Field names mirror the
 *  multi-view `LiveCandidate` shape so the watch page can pass these
 *  straight into the candidate map. */
export interface OngoingEventRosterStream {
  id: string;
  platform: 'youtube' | 'twitch';
  platformVideoId: string;
  title: string;
  thumbnailUrl: string | null;
  concurrentViewers: number | null;
  channel: {
    id: string;
    slug: string;
    displayName: string;
    avatarUrl: string | null;
    platformHandle: string | null;
  };
}

export interface OngoingEventMultiView {
  /** Representative member event id — the key new `?mv=` links carry. */
  eventId: string;
  /**
   * Every member event id in this (possibly team-folded) group — the live
   * members PLUS every sibling sub-event sharing the tag base that has no
   * live POV right now. `?mv=` deep links are validated by membership here,
   * so a link minted against one team sub-event keeps resolving after the
   * fold, and after that sub-event's own POVs have ended while the event is
   * still live (see `attachSiblingEventIds`).
   */
  eventIds: string[];
  title: string;
  /**
   * Curated one-liner from the stream-health routine, keyed by locale
   * (`ja` / `en` / `zh-Hant` / `zh-Hans`); null until researched. Resolve
   * with `pickLocalizedText` — never render the map itself.
   */
  description: Record<string, string> | null;
  /** Live roster POVs, highest viewers first. ≥2 by construction. */
  roster: OngoingEventRosterStream[];
  /** Live external guests (unexpired temp pages) chipped on any live POV. */
  externals: ExternalCollaboratorCandidate[];
  /**
   * Routine curation flag, reported rather than applied here. It is a
   * *presentation* opt-out for the home banner only — this query is also the
   * watch page's `?mv=` share-link validator, and filtering hidden events out
   * of it would silently break existing deep links. Filter on this in the
   * banner path (see `_ongoing-event-rail.tsx`), never in the shared query.
   */
  bannerHidden: boolean;
}

export const getOngoingEventMultiViews = cachedQuery(
  async (): Promise<OngoingEventMultiView[]> => {
    // The home page is normally prerendered. CI deliberately supplies a
    // placeholder DATABASE_URL, so every data-backed static query must
    // degrade to empty during that build while Vercel's real-DB build still
    // bakes complete content.
    if (skipBuildTimeQuery()) return [];

    // PostgreSQL remains selected until full website cutover acceptance. A
    // native request reads the same three steps from D1 and never opens a
    // PostgreSQL connection.
    const native = getNativeWebStore(createD1OngoingEventStore);
    const db = native ? null : getDb();

    // 1) Every live, visible member stream of every event, with the channel
    //    fields a multi-view tile needs. Grouping happens in JS — the row
    //    count is bounded by "streams live right now", which is small.
    const rows = native ? await native.liveMembers() : await db!
      .select({
        eventId: streamEvent.id,
        eventTitle: streamEvent.title,
        eventTag: streamEvent.eventTag,
        eventDescription: streamEvent.description,
        eventBannerHidden: streamEvent.bannerHidden,
        streamId: stream.id,
        platform: stream.platform,
        platformVideoId: stream.platformVideoId,
        title: stream.title,
        thumbnailUrl: stream.thumbnailUrl,
        concurrentViewers: stream.concurrentViewers,
        channelId: channel.id,
        channelSlug: channel.slug,
        channelDisplayName: channel.displayName,
        channelAvatarUrl: channel.avatarUrl,
        channelPlatformHandle: channelPlatformLink.platformHandle,
      })
      .from(streamEventStream)
      .innerJoin(streamEvent, eq(streamEvent.id, streamEventStream.eventId))
      .innerJoin(stream, eq(stream.id, streamEventStream.streamId))
      .innerJoin(channel, eq(channel.id, stream.channelId))
      .leftJoin(
        channelPlatformLink,
        and(
          eq(channelPlatformLink.channelId, channel.id),
          eq(channelPlatformLink.platform, stream.platform),
        ),
      )
      .where(and(eq(stream.status, 'live'), visibleStream))
      .orderBy(desc(stream.concurrentViewers), asc(stream.actualStartAt));

    const byEvent = new Map<
      string,
      {
        title: string;
        eventTag: string | null;
        description: Record<string, string> | null;
        bannerHidden: boolean;
        roster: OngoingEventRosterStream[];
        channelIds: Set<string>;
      }
    >();
    for (const r of rows) {
      let ev = byEvent.get(r.eventId);
      if (!ev) {
        ev = {
          title: r.eventTitle,
          eventTag: r.eventTag,
          description: r.eventDescription,
          bannerHidden: r.eventBannerHidden,
          roster: [],
          channelIds: new Set(),
        };
        byEvent.set(r.eventId, ev);
      }
      // One tile per channel: a channel with two live rows in the same
      // event (rare re-stream glitch) would render as duplicate tiles.
      if (ev.channelIds.has(r.channelId)) continue;
      ev.channelIds.add(r.channelId);
      ev.roster.push({
        id: r.streamId,
        platform: r.platform,
        platformVideoId: r.platformVideoId,
        title: r.title,
        thumbnailUrl: r.thumbnailUrl,
        concurrentViewers: r.concurrentViewers,
        channel: {
          id: r.channelId,
          slug: r.channelSlug,
          displayName: r.channelDisplayName,
          avatarUrl: r.channelAvatarUrl,
          platformHandle: r.channelPlatformHandle,
        },
      });
    }

    // Fold team sub-events (tag + T1, T2, …) back into their umbrella
    // event — pure logic, unit-tested in fold.test.ts.
    const groups = foldEventGroups(
      [...byEvent.entries()].map(([eventId, ev]) => ({ eventId, ...ev })),
    );
    for (const g of groups) {
      g.roster.sort(
        (a, b) => (b.concurrentViewers ?? -1) - (a.concurrentViewers ?? -1),
      );
    }

    // ≥2 members applies to the folded group, not the sub-event: four teams
    // with one live POV each is four people live in one event.
    const ongoing = groups
      .filter((ev) => ev.roster.length >= 2)
      .sort((a, b) => b.roster.length - a.roster.length);

    if (ongoing.length === 0) return [];

    // 2) External guests: approved external_streamers chipped on any of the
    //    live member streams, with an unexpired LIVE temp page, deduped
    //    against roster broadcasts the same way the per-host candidate
    //    query does. Runs after (not alongside) query 1 — see module note.
    //    UUID lists must be bound per-element (`::uuid` each); an
    //    `ANY(::uuid[])` bind throws through this driver (see memory:
    //    drizzle_uuid_array_param).
    const memberStreamIds = ongoing.flatMap((ev) => ev.roster.map((s) => s.id));
    const idList = sql.join(
      memberStreamIds.map((id) => sql`${id}::uuid`),
      sql`, `,
    );
    // Keep the host in the DISTINCT key. The same guest broadcast can be
    // chipped on POVs from separate events; collapsing by external stream
    // here would discard one event association before the JS per-event dedupe.
    const extRows = (native ? await native.externals(ongoing.map((ev) => ev.roster.map((s) => s.id))) : await db!.execute(sql`
      SELECT DISTINCT ON (sc.stream_id, es_active.id)
        sc.stream_id                  AS "hostStreamId",
        es_active.id                  AS "streamId",
        es_active.platform            AS "platform",
        es_active.platform_video_id   AS "platformVideoId",
        es_active.title               AS "title",
        es_active.thumbnail_url       AS "thumbnailUrl",
        es_active.status              AS "status",
        x.display_name                AS "displayName",
        x.raw_name                    AS "rawName",
        x.avatar_url                  AS "avatarUrl",
        ${externalSlotSql('x', sql`es_active.platform`, 'handle')} AS "platformHandle"
      FROM stream_collaborator sc
      JOIN external_streamer x ON x.id = sc.external_streamer_id
      JOIN external_stream es_active ON es_active.external_streamer_id = x.id
      LEFT JOIN stream roster_dup
        ON roster_dup.platform = es_active.platform
       AND roster_dup.platform_video_id = es_active.platform_video_id
      WHERE sc.stream_id IN (${idList})
        AND sc.review_status <> 'rejected'
        AND x.review_status = 'approved'
        AND ${currentExternalBroadcastSql('es_active','x','sc')}
        AND es_active.status = 'live'
        AND roster_dup.id IS NULL
      ORDER BY
        sc.stream_id,
        es_active.id,
        COALESCE(es_active.actual_start_at, es_active.scheduled_start_at, es_active.created_at) DESC
    `)) as Array<{
      hostStreamId: string;
      streamId: string;
      platform: 'youtube' | 'twitch';
      platformVideoId: string;
      title: string | null;
      thumbnailUrl: string | null;
      status: 'live' | 'scheduled' | 'ended';
      displayName: string | null;
      rawName: string;
      avatarUrl: string | null;
      platformHandle: string | null;
    }>;

    const hostToEvent = new Map<string, string>();
    for (const ev of ongoing) {
      for (const s of ev.roster) hostToEvent.set(s.id, ev.groupKey);
    }
    const externalsByEvent = new Map<string, ExternalCollaboratorCandidate[]>();
    const seenPerEvent = new Set<string>();
    for (const r of extRows) {
      const groupKey = hostToEvent.get(r.hostStreamId);
      if (!groupKey) continue;
      const dedupeKey = `${groupKey}:${r.streamId}`;
      if (seenPerEvent.has(dedupeKey)) continue;
      seenPerEvent.add(dedupeKey);
      const list = externalsByEvent.get(groupKey) ?? [];
      list.push({
        streamId: r.streamId,
        platform: r.platform,
        platformVideoId: r.platformVideoId,
        title: r.title ?? r.displayName ?? r.rawName,
        thumbnailUrl: r.thumbnailUrl,
        status: r.status,
        displayName: r.displayName || r.rawName,
        avatarUrl: r.avatarUrl,
        channelHandle: r.platformHandle,
      });
      externalsByEvent.set(groupKey, list);
    }

    // 3) Sibling sub-events with NO live POV right now. A `?mv=` link carries
    //    the group's representative event id — whichever member the routine
    //    curated, say T4. Once T4's POVs end while T9 still has two live, T4
    //    is absent from query 1, the fold collapses to the lone T9 event, and
    //    the T4-minted link stopped resolving although the event is still
    //    live. Pull every stream_event sharing a group's tag base so the
    //    membership check covers the offline siblings too. `starts_with` is
    //    the cheap prefilter (no LIKE escaping); the exact base match
    //    happens in `attachSiblingEventIds`. Sequential, like the reads
    //    above (module note); skipped entirely for untagged groups.
    //    Time-bounded: recurring tournaments reuse their tag family across
    //    seasons (レオカスT1 last spring is not a sibling of this week's),
    //    so only rows whose window touches the last/next three days count.
    //    NULL bounds are kept — the worker leaves them unset until it knows.
    const tagBases = [
      ...new Set(ongoing.map((ev) => ev.tagBase).filter((b): b is string => b !== null)),
    ];
    const siblingRows =
      tagBases.length === 0
        ? []
        : native ? await native.siblings(tagBases) : await db!
            .select({ eventId: streamEvent.id, eventTag: streamEvent.eventTag })
            .from(streamEvent)
            .where(
              and(
                or(...tagBases.map((base) => sql`starts_with(${streamEvent.eventTag}, ${base})`)),
                sql`(${streamEvent.startsAt} IS NULL OR ${streamEvent.startsAt} < NOW() + INTERVAL '3 days')`,
                sql`(${streamEvent.endsAt} IS NULL OR ${streamEvent.endsAt} > NOW() - INTERVAL '3 days')`,
              ),
            );
    const withSiblings = attachSiblingEventIds(ongoing, siblingRows);

    return withSiblings.map((ev) => ({
      eventId: ev.eventId,
      eventIds: ev.eventIds,
      title: ev.title,
      description: ev.description,
      roster: ev.roster,
      externals: externalsByEvent.get(ev.groupKey) ?? [],
      bannerHidden: ev.bannerHidden,
    }));
  },
  ['ongoing-event-multi-views'],
  { revalidate: 30, tags: ['streams'] },
);

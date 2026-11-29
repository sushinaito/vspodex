import { externalLiveEnabled } from '@tsukimi/db';
import { createNativePublicRead, nativePublicIdentity, nativeVisibleStreamWhere, type PublicReadBinding } from '@/lib/db/d1-public-read';
import { nativeCurrentExternalBroadcast } from '@/lib/streams/d1-multi-view-store';

type Platform = 'youtube' | 'twitch';
export interface OngoingLiveMemberRow {
  eventId: string; eventTitle: string; eventTag: string | null;
  eventDescription: Record<string, string> | null; eventBannerHidden: boolean;
  streamId: string; platform: Platform; platformVideoId: string; title: string;
  thumbnailUrl: string | null; concurrentViewers: number | null;
  channelId: string; channelSlug: string; channelDisplayName: string;
  channelAvatarUrl: string | null; channelPlatformHandle: string | null;
}
export interface OngoingExternalRow {
  hostStreamId: string; streamId: string; platform: Platform; platformVideoId: string;
  title: string | null; thumbnailUrl: string | null; status: 'live' | 'scheduled' | 'ended';
  displayName: string | null; rawName: string; avatarUrl: string | null; platformHandle: string | null;
}
interface OngoingSiblingRow { eventId: string; eventTag: string | null }

// Imported timestamps are canonical UTC text with six fractional digits.
const shifted = (modifier: string) => `(strftime('%Y-%m-%dT%H:%M:%f','now','${modifier}')||'000Z')`;
// CROSS JOIN pins the join order (SQLite keeps it as written): start from the
// few live streams or member streams, never from an archive-sized table.
// PostgreSQL orders NULLs first when descending and last when ascending;
// SQLite does the opposite. The source leaves full ties unordered; the last
// two keys only make them repeatable here.
const memberSql = `
  SELECT e.id AS eventId,e.title AS eventTitle,e.event_tag AS eventTag,
    CASE WHEN row_number() OVER(PARTITION BY e.id ORDER BY s.id,l.id)=1 THEN e.description END AS eventDescription,
    e.banner_hidden AS eventBannerHidden,s.id AS streamId,s.platform AS platform,s.platform_video_id AS platformVideoId,
    s.title AS title,s.thumbnail_url AS thumbnailUrl,s.concurrent_viewers AS concurrentViewers,
    c.id AS channelId,c.slug AS channelSlug,c.display_name AS channelDisplayName,c.avatar_url AS channelAvatarUrl,
    l.platform_handle AS channelPlatformHandle
  FROM public__stream s INDEXED BY public__stream_status_scheduled_idx
    CROSS JOIN public__stream_event_stream ses ON ses.stream_id=s.id
    CROSS JOIN public__stream_event e ON e.id=ses.event_id
    CROSS JOIN public__channel c ON c.id=s.channel_id
    LEFT JOIN public__channel_platform_link l ON l.channel_id=c.id AND l.platform=s.platform
  WHERE s.status='live' AND ${nativeVisibleStreamWhere('s', 'c')}
  ORDER BY s.concurrent_viewers DESC NULLS FIRST,s.actual_start_at ASC NULLS LAST,s.id,l.id`;
// starts_with() is an exact, case-sensitive prefix test. The range finds the
// prefix through the tag index and substr() confirms it. U+10FFFF is the
// largest code point, so only a tag that continues with that noncharacter
// directly after the base falls outside the range.
const siblingSql = `
  SELECT DISTINCT e.id AS eventId,e.event_tag AS eventTag
  FROM json_each(?1) b CROSS JOIN public__stream_event e INDEXED BY public__stream_event_event_tag_unique
    ON e.event_tag>=b.value AND e.event_tag<b.value||char(1114111)
  WHERE e.event_tag IS NOT NULL AND substr(e.event_tag,1,length(b.value))=b.value
    AND (e.starts_at IS NULL OR e.starts_at<${shifted('+3 days')})
    AND (e.ends_at IS NULL OR e.ends_at>${shifted('-3 days')})
  ORDER BY e.id`;

/**
 * Native reads for the ongoing-event rail and the watch page's `?mv=`
 * validator: the same three sequential reads as the PostgreSQL source, each
 * one bounded, index-served statement. Nothing here writes or calls a provider.
 */
export function createD1OngoingEventStore(binding: PublicReadBinding) {
  const read = createNativePublicRead(binding);
  return {
    /** Every live, visible member stream of every event, in source order. */
    async liveMembers(): Promise<OngoingLiveMemberRow[]> {
      const rows = await read<Omit<OngoingLiveMemberRow, 'eventDescription' | 'eventBannerHidden'>
        & { eventDescription: string | null; eventBannerHidden: number }>(memberSql, [], 100000);
      // The curated description is per event, not per stream. It travels on
      // one row of each event so a large event stays inside the receipt bound.
      const descriptions = new Map<string, Record<string, string>>();
      for (const row of rows) {
        const parsed = row.eventDescription === null ? null : JSON.parse(row.eventDescription) as Record<string, string> | null;
        if (parsed !== null) descriptions.set(row.eventId, parsed);
      }
      return rows.map((row) => ({
        ...row,
        eventDescription: descriptions.get(row.eventId) ?? null,
        eventBannerHidden: Boolean(row.eventBannerHidden),
      }));
    },
    /**
     * Live external guests chipped on the member streams. `groups` holds the
     * member stream ids of each folded event. The source returns one row per
     * (host stream, guest broadcast) and its caller keeps the first per event;
     * this returns that first row directly, so a guest chipped on every POV of
     * a large event is one row, not one per POV.
     */
    externals(groups: string[][]): Promise<OngoingExternalRow[]> {
      // With permanent pages on, the current-broadcast rule names the row by
      // id. The legacy expiry rule does not, and without this pin SQLite walks
      // every unexpired live broadcast (status index) once per chip.
      const guestBroadcasts = externalLiveEnabled() ? '' : 'INDEXED BY public__external_stream_streamer_idx';
      return read<OngoingExternalRow>(`
        WITH member(stream_id,grp) AS MATERIALIZED(SELECT m.value,g.key FROM json_each(?1) g,json_each(g.value) m)
        SELECT min(sc.stream_id) AS hostStreamId,es.id AS streamId,es.platform AS platform,es.platform_video_id AS platformVideoId,
          es.title AS title,es.thumbnail_url AS thumbnailUrl,es.status AS status,x.display_name AS displayName,x.raw_name AS rawName,
          x.avatar_url AS avatarUrl,CASE WHEN es.platform=x.secondary_platform THEN x.secondary_handle ELSE x.platform_handle END AS platformHandle
        FROM member CROSS JOIN public__stream_collaborator sc ON sc.stream_id=member.stream_id
          CROSS JOIN public__external_streamer x ON x.id=sc.external_streamer_id
          CROSS JOIN public__external_stream es ${guestBroadcasts} ON es.external_streamer_id=x.id
          LEFT JOIN public__stream roster_dup ON roster_dup.platform=es.platform AND roster_dup.platform_video_id=es.platform_video_id
        WHERE sc.review_status<>'rejected' AND x.review_status='approved' AND ${nativeCurrentExternalBroadcast()} AND es.status='live' AND roster_dup.id IS NULL
        GROUP BY member.grp,es.id ORDER BY hostStreamId,es.id
      `, [JSON.stringify(groups.map((ids) => ids.map(nativePublicIdentity)))], 100000);
    },
    /** Tagged events sharing a base with a live group, inside the ±3 day window. */
    siblings(tagBases: string[]): Promise<OngoingSiblingRow[]> {
      return read<OngoingSiblingRow>(siblingSql, [JSON.stringify(tagBases)], 100000);
    },
  };
}

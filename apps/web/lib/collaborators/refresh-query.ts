import { currentExternalBroadcastSql } from '@/lib/external-live/current-sql';
import { getDb, sql, visibleStreamWhere, externalSlotSql } from '@tsukimi/db';
import { getStreamCollaborators } from './queries';
import { refreshKnownYoutubeStatus } from './known-youtube-status';
import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1CollabReadStore } from './d1-read-store';
import {
  COLLAB_MAX_CHIPS,
  COLLAB_MAX_CANDIDATES,
  type CollabSnapshot,
} from './refresh';

/** Three sequential bounded snapshot reads, plus a shared, budgeted status
 * check for known waiting rooms. No descriptions, aliases or discovery. */
export async function loadCollabSnapshot(
  streamId: string,
  onReadBytes?: (bytes: number) => void,
): Promise<CollabSnapshot | null> {
  // PostgreSQL stays the default; a native request reads the same rows from D1.
  const native = getNativeWebStore(createD1CollabReadStore);
  const db = native ? null : getDb();
  const hosts = native ? await native.refreshHost(streamId) : await db!.execute<{
    status: CollabSnapshot['status'];
    isClassified: boolean;
  }>(sql`
    SELECT s.status, EXISTS(SELECT 1 FROM stream_classification sc WHERE sc.stream_id=s.id) AS "isClassified"
    FROM stream s JOIN channel c ON c.id=s.channel_id
    WHERE s.id=${streamId}::uuid AND ${sql.raw(visibleStreamWhere('s', 'c'))}
    LIMIT 1
  `);
  onReadBytes?.(Buffer.byteLength(JSON.stringify(hosts)));
  const host = hosts[0];
  if (!host) return null;
  if (host.status === 'live') await refreshKnownYoutubeStatus(streamId, onReadBytes);
  const chips = await getStreamCollaborators(streamId, {
    persistedOnly: true,
    limit: COLLAB_MAX_CHIPS,
    onReadBytes,
  });
  const result: CollabSnapshot = {
    streamId,
    ...host,
    chips,
    live: [],
    external: [],
  };
  if (host.status !== 'live') return result;
  // Use the same partner selected for the chip's watch link, with approval,
  // visibility and expiry rechecked below. No second collaboration heuristic.
  const roster = chips.filter(
    (c) =>
      c.reviewStatus === 'approved' &&
      c.channel &&
      c.relatedStream?.status === 'live',
  );
  const external = chips.filter(
    (c) =>
      c.reviewStatus === 'approved' &&
      c.external?.activeStream?.status === 'live',
  );
  if (!roster.length && !external.length) return result;
  const rosterWhere = roster.length
    ? sql.join(
        roster.map(
          (c) =>
            sql`(s.channel_id=${c.channel!.id}::uuid AND s.platform=${c.relatedStream!.platform} AND s.platform_video_id=${c.relatedStream!.platformVideoId})`,
        ),
        sql` OR `,
      )
    : sql`false`;
  const externalWhere = external.length
    ? sql.join(
        external.map(
          (c) =>
            sql`(x.id=${c.external!.id}::uuid AND es.platform=${c.external!.activeStream!.platform} AND es.platform_video_id=${c.external!.activeStream!.platformVideoId})`,
        ),
        sql` OR `,
      )
    : sql`false`;
  const rows = native ? await native.liveCandidates(
    streamId,
    roster.map((c) => ({ channelId: c.channel!.id, ...c.relatedStream! })),
    external.map((c) => ({ externalId: c.external!.id, ...c.external!.activeStream! })),
    COLLAB_MAX_CANDIDATES,
  ) : await db!.execute<{
    kind: 'roster' | 'external';
    externalStreamerId: string | null;
    streamId: string;
    platform: 'youtube' | 'twitch';
    platformVideoId: string;
    title: string;
    thumbnailUrl: string | null;
    concurrentViewers: number | null;
    displayName: string;
    avatarUrl: string | null;
    channelId: string | null;
    slug: string | null;
    platformHandle: string | null;
  }>(sql`
    SELECT * FROM (
      SELECT DISTINCT ON ("streamId") * FROM (
      SELECT 'roster' AS kind, NULL::uuid AS "externalStreamerId", s.id AS "streamId", s.platform, s.platform_video_id AS "platformVideoId",
        left(s.title,128) AS title,
        CASE WHEN octet_length(s.thumbnail_url)<=512 THEN s.thumbnail_url END AS "thumbnailUrl",
        s.concurrent_viewers AS "concurrentViewers", left(c.display_name,64) AS "displayName",
        CASE WHEN octet_length(c.avatar_url)<=512 THEN c.avatar_url END AS "avatarUrl",
        c.id AS "channelId", c.slug AS slug,
        CASE WHEN octet_length(cpl.platform_handle)<=128 THEN cpl.platform_handle END AS "platformHandle"
      FROM stream s JOIN channel c ON c.id=s.channel_id
      LEFT JOIN channel_platform_link cpl ON cpl.channel_id=c.id AND cpl.platform=s.platform
      WHERE (${rosterWhere}) AND s.status='live' AND ${sql.raw(visibleStreamWhere('s', 'c'))}
        AND octet_length(s.platform_video_id)<=128 AND octet_length(c.slug)<=256
      UNION ALL
      SELECT 'external', x.id, es.id, es.platform, es.platform_video_id,
        left(COALESCE(es.title,''),128),
        CASE WHEN octet_length(es.thumbnail_url)<=512 THEN es.thumbnail_url END,
        NULL::integer, left(COALESCE(x.display_name,x.raw_name),64),
        CASE WHEN octet_length(x.avatar_url)<=512 THEN x.avatar_url END,
        NULL::uuid, NULL::text,
        CASE WHEN octet_length(${externalSlotSql('x', sql`es.platform`, 'handle')})<=128 THEN ${externalSlotSql('x', sql`es.platform`, 'handle')} END
      FROM external_stream es JOIN external_streamer x ON x.id=es.external_streamer_id
      WHERE (${externalWhere}) AND x.review_status='approved' AND es.status='live' AND ${process.env.EXTERNAL_LIVE_PAGES_ENABLED === '1' ? sql`EXISTS(SELECT 1 FROM stream_collaborator sc WHERE sc.stream_id=${streamId}::uuid AND sc.external_streamer_id=x.id AND sc.review_status<>'rejected' AND ${currentExternalBroadcastSql('es','x','sc')})` : sql`es.expires_at>now()`}
        AND octet_length(es.platform_video_id)<=128
        AND NOT EXISTS(SELECT 1 FROM stream dup WHERE dup.platform=es.platform AND dup.platform_video_id=es.platform_video_id)
      ) candidates
      ORDER BY "streamId", "platformHandle" ASC NULLS LAST
    ) unique_candidates
    ORDER BY (kind='roster') DESC, "displayName", "streamId"
    LIMIT ${COLLAB_MAX_CANDIDATES}
  `);
  onReadBytes?.(Buffer.byteLength(JSON.stringify(rows)));
  for (const row of rows) {
    const brief = {
      streamId: row.streamId,
      channelDisplayName: row.displayName,
      channelAvatarUrl: row.avatarUrl,
    };
    if (row.kind === 'roster') {
      result.live.push({
        ...brief,
        kind: 'roster',
        candidate: {
          id: row.streamId,
          platform: row.platform,
          platformVideoId: row.platformVideoId,
          title: row.title,
          thumbnailUrl: row.thumbnailUrl,
          concurrentViewers: row.concurrentViewers,
          channel: {
            id: row.channelId!,
            slug: row.slug!,
            displayName: row.displayName,
            avatarUrl: row.avatarUrl,
            platformHandle: row.platformHandle,
          },
        },
      });
    } else {
      result.live.push({ ...brief, kind: 'external' });
      result.external.push({
        ...(process.env.EXTERNAL_LIVE_PAGES_ENABLED === '1' && row.externalStreamerId ? {externalStreamerId:row.externalStreamerId} : {}),
        streamId: row.streamId,
        platform: row.platform,
        platformVideoId: row.platformVideoId,
        title: row.title,
        thumbnailUrl: row.thumbnailUrl,
        status: 'live',
        displayName: row.displayName,
        avatarUrl: row.avatarUrl,
        channelHandle: row.platformHandle,
      });
    }
  }
  return result;
}

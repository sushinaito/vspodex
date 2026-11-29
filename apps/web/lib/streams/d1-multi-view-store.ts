import { COLLAB_EVENT_MAX_CHANNELS, CO_BROADCAST_WINDOW_SECONDS, externalLiveEnabled, orgChannelSlugSqlList } from '@tsukimi/db';
import { createNativePublicRead, nativePublicIdentity, nativeVisibleStreamWhere, type PublicReadBinding } from '@/lib/db/d1-public-read';
import { EXTERNAL_LIVE_MAX_EVIDENCE_AGE_MS } from '@/lib/external-live/timing';
import type { ExternalCollaboratorCandidate, LiveGuestHost } from './multi-view-suggest';

interface HostRow { id: string; channelId: string; title: string; description: string | null; isClassified: boolean }
interface RosterRow {
  streamId: string; channelId: string; displayName: string; avatarUrl: string | null;
  startedAtEpoch: number; sharesEvent: boolean; platform: 'youtube' | 'twitch';
  platformVideoId: string; title: string; thumbnailUrl: string | null; concurrentViewers: number | null;
  channelSlug: string; platformHandle: string | null;
}
interface ExternalRow {
  streamId: string; externalStreamerId: string; platform: 'youtube' | 'twitch';
  platformVideoId: string; title: string | null; thumbnailUrl: string | null;
  status: ExternalCollaboratorCandidate['status']; displayName: string | null; rawName: string;
  avatarUrl: string | null; platformHandle: string | null;
}
const micros = (v: string) => `(unixepoch(substr(${v},1,19))*1000000+CAST(substr(${v},21,6) AS INTEGER))`;
const anchor = (s: string) => `coalesce(${s}.actual_start_at,${s}.scheduled_start_at,${s}.created_at)`;
const clock = "(strftime('%Y-%m-%dT%H:%M:%f','now')||'000Z')";
const orgs = orgChannelSlugSqlList();
function currentExternal() {
  if (!externalLiveEnabled()) return `es.expires_at>${clock}`;
  return `EXISTS(SELECT 1 FROM public__external_streamer_live_state q
    JOIN app_external_live_accounts a ON a.external_streamer_id=x.id AND a.platform=q.platform AND a.account_key=q.account_key
    WHERE q.external_streamer_id=x.id AND q.current_stream_id=es.id AND q.state='live'
      AND q.checked_at>(strftime('%Y-%m-%dT%H:%M:%f','now','-${EXTERNAL_LIVE_MAX_EVIDENCE_AGE_MS / 1000} seconds')||'000Z'))
    AND es.id IN(sc.external_youtube_stream_id,sc.external_twitch_stream_id)`;
}
/** Reused by the native collaborator readers; `currentExternal` expects aliases es/x/sc. */
export { micros as nativeTimestampMicros, anchor as nativeStreamAnchor, clock as nativeClock, currentExternal as nativeCurrentExternalBroadcast };
const externalProjection = `es.id AS streamId,x.id AS externalStreamerId,es.platform,es.platform_video_id AS platformVideoId,
  es.title,es.thumbnail_url AS thumbnailUrl,es.status,x.display_name AS displayName,x.raw_name AS rawName,
  x.avatar_url AS avatarUrl,CASE WHEN es.platform=x.secondary_platform THEN x.secondary_handle ELSE x.platform_handle END AS platformHandle`;
const externalJoins = `JOIN public__external_streamer x ON x.id=sc.external_streamer_id
  JOIN public__external_stream es ON es.external_streamer_id=x.id
  LEFT JOIN public__stream roster_dup ON roster_dup.platform=es.platform AND roster_dup.platform_video_id=es.platform_video_id`;

/** Only the requested host/current live relationships are read. No external provider calls. */
export function createD1MultiViewStore(binding: PublicReadBinding) {
  const read = createNativePublicRead(binding);
  return {
    async host(streamId: string): Promise<HostRow[]> {
      const rows = await read<Omit<HostRow, 'isClassified'> & { isClassified: number }>(`
        SELECT s.id,s.channel_id AS channelId,s.title,s.description,(k.stream_id IS NOT NULL) AS isClassified
        FROM public__stream s LEFT JOIN public__stream_classification k ON k.stream_id=s.id WHERE s.id=? LIMIT 1
      `, [nativePublicIdentity(streamId)], 1);
      return rows.map(row => ({ ...row, isClassified: Boolean(row.isClassified) }));
    },
    partnerChannels(streamId: string) {
      return read<{ channelId: string }>(`
        WITH hs AS(SELECT id,channel_id,${anchor('s')} AS anchor_at FROM public__stream s WHERE id=?1),
        events AS MATERIALIZED(SELECT event_id FROM public__stream_event_stream WHERE stream_id=?1),
        sizes AS MATERIALIZED(SELECT events.event_id,(SELECT count(DISTINCT s.channel_id)
          FROM public__stream_event_stream es JOIN public__stream s ON s.id=es.stream_id
          WHERE es.event_id=events.event_id) AS n FROM events)
        SELECT DISTINCT sc.matched_channel_id AS channelId FROM hs
          JOIN public__stream_collaborator sc ON sc.stream_id=hs.id JOIN public__channel c ON c.id=sc.matched_channel_id
          WHERE sc.review_status='approved' AND sc.matched_channel_id IS NOT NULL AND sc.matched_channel_id<>hs.channel_id
            AND c.is_active=1 AND c.review_status='approved' AND c.slug NOT IN ${orgs}
        UNION
        SELECT DISTINCT s.channel_id AS channelId FROM hs JOIN events ON true JOIN sizes ON sizes.event_id=events.event_id
          JOIN public__stream_event_stream es ON es.event_id=events.event_id AND es.stream_id<>hs.id
          JOIN public__stream s ON s.id=es.stream_id JOIN public__channel c ON c.id=s.channel_id
          WHERE s.channel_id<>hs.channel_id AND s.is_hidden=false AND c.is_active=1 AND c.review_status='approved'
            AND sizes.n<=?2 AND c.slug NOT IN ${orgs}
            AND abs(${micros(anchor('s'))}-${micros('hs.anchor_at')})<=?3
      `, [nativePublicIdentity(streamId), COLLAB_EVENT_MAX_CHANNELS, CO_BROADCAST_WINDOW_SECONDS * 1000000], 100000);
    },
    async roster(streamId: string, channelIds: string[]): Promise<RosterRow[]> {
      const at = micros(anchor('s'));
      const rows = await read<Omit<RosterRow, 'sharesEvent'> & { sharesEvent: number }>(`
        WITH hs AS(SELECT id,${anchor('s')} AS anchor_at FROM public__stream s WHERE id=?1),
        host_events AS(SELECT event_id FROM public__stream_event_stream WHERE stream_id=?1)
        SELECT s.id AS streamId,s.channel_id AS channelId,s.platform,s.platform_video_id AS platformVideoId,
          s.title,s.thumbnail_url AS thumbnailUrl,s.concurrent_viewers AS concurrentViewers,
          c.display_name AS displayName,c.avatar_url AS avatarUrl,c.slug AS channelSlug,l.platform_handle AS platformHandle,
          CAST((${at}+CASE WHEN ${at}>=0 THEN 500000 ELSE -500000 END)/1000000 AS INTEGER) AS startedAtEpoch,
          EXISTS(SELECT 1 FROM public__stream_event_stream es WHERE es.stream_id=s.id AND es.event_id IN(SELECT event_id FROM host_events)) AS sharesEvent
        FROM public__stream s JOIN public__channel c ON c.id=s.channel_id
          LEFT JOIN public__channel_platform_link l ON l.channel_id=c.id AND l.platform=s.platform JOIN hs ON true
        WHERE s.channel_id IN(SELECT value FROM json_each(?2)) AND s.status='live' AND s.is_hidden=false
          AND c.is_active=1 AND c.review_status='approved' AND c.slug NOT IN ${orgs} AND s.id<>hs.id
          AND abs(${at}-${micros('hs.anchor_at')})<=?3
      `, [nativePublicIdentity(streamId), JSON.stringify(channelIds.map(nativePublicIdentity)), CO_BROADCAST_WINDOW_SECONDS * 1000000], 100000);
      return rows.map(row => ({ ...row, sharesEvent: Boolean(row.sharesEvent) }));
    },
    externalBriefs(streamId: string, limit: number) {
      return read<{ streamId: string; displayName: string | null; rawName: string; avatarUrl: string | null }>(`
        WITH ranked AS(SELECT es.id AS streamId,x.display_name AS displayName,x.raw_name AS rawName,x.avatar_url AS avatarUrl,
          row_number()OVER(PARTITION BY x.id ORDER BY ${anchor('es')} DESC) AS rn
          FROM public__stream_collaborator sc ${externalJoins}
          WHERE sc.stream_id=? AND sc.review_status<>'rejected' AND x.review_status='approved' AND es.status='live' AND ${currentExternal()} AND roster_dup.id IS NULL)
        SELECT streamId,displayName,rawName,avatarUrl FROM ranked WHERE rn=1 ORDER BY displayName ASC NULLS LAST LIMIT ?
      `, [nativePublicIdentity(streamId), limit], limit);
    },
    externalCandidates(streamId: string) {
      // Source has no candidate cap: narrow by the host and retain every identity.
      // Full-data receipt fit is an activation gate, never a silent LIMIT/truncation.
      return read<ExternalRow>(`
        WITH ranked AS(SELECT ${externalProjection},row_number()OVER(PARTITION BY x.id ORDER BY ${anchor('es')} DESC) AS rn
          FROM public__stream_collaborator sc ${externalJoins}
          WHERE sc.stream_id=? AND sc.review_status<>'rejected' AND x.review_status='approved' AND ${currentExternal()} AND es.status='live' AND roster_dup.id IS NULL)
        SELECT streamId,externalStreamerId,platform,platformVideoId,title,thumbnailUrl,status,displayName,rawName,avatarUrl,platformHandle
          FROM ranked WHERE rn=1 ORDER BY externalStreamerId
      `, [nativePublicIdentity(streamId)], 100000);
    },
    async guests(limit: number): Promise<Array<ExternalRow & { hosts: LiveGuestHost[] }>> {
      const rows = await read<ExternalRow & { hosts: string }>(`
        WITH sc AS MATERIALIZED(
          SELECT c.external_streamer_id,c.external_youtube_stream_id,c.external_twitch_stream_id,s.id AS host_stream_id,ch.display_name AS host_name
          FROM public__stream s JOIN public__channel ch ON ch.id=s.channel_id JOIN public__stream_collaborator c ON c.stream_id=s.id
          WHERE s.status='live' AND ${nativeVisibleStreamWhere('s', 'ch')} AND c.external_streamer_id IS NOT NULL
            AND c.review_status<>'rejected'
        ), eligible AS MATERIALIZED(
          SELECT ${externalProjection},${anchor('es')} AS anchor,sc.host_stream_id,sc.host_name FROM sc ${externalJoins}
          WHERE x.review_status='approved' AND ${currentExternal()} AND es.status='live' AND roster_dup.id IS NULL
        ), ranked AS(SELECT *,row_number()OVER(PARTITION BY externalStreamerId ORDER BY anchor DESC) AS rn FROM eligible),
        picked AS(SELECT * FROM ranked WHERE rn=1)
        SELECT streamId,externalStreamerId,platform,platformVideoId,title,thumbnailUrl,status,displayName,rawName,avatarUrl,platformHandle,
          (SELECT json_group_array(json_object('streamId',host_stream_id,'displayName',host_name)) FROM(
            SELECT DISTINCT e.host_stream_id,e.host_name FROM eligible e
            WHERE e.externalStreamerId=picked.externalStreamerId AND e.streamId=picked.streamId ORDER BY e.host_stream_id
          )) AS hosts FROM picked ORDER BY coalesce(displayName,rawName) LIMIT ?
      `, [limit], limit);
      return rows.map(row => ({ ...row, hosts: JSON.parse(row.hosts) as LiveGuestHost[] }));
    },
  };
}

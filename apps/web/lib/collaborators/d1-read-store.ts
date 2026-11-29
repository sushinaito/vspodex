import { createHash } from 'node:crypto';
import {
  CO_BROADCAST_WINDOW_SECONDS, COLLAB_EVENT_MAX_CHANNELS, currentQueryAbortSignal, externalLiveEnabled,
  orgChannelSlugSqlList, visibleChannelWhere,
} from '@tsukimi/db';
import { withD1YouTubeCommit } from '@tsukimi/db/d1';
import { nativePublicIdentity, nativeVisibleStreamWhere } from '@/lib/db/d1-public-read';
import type { NativeWebBinding } from '@/lib/db/native-web-context';
import { EXTERNAL_LIVE_MAX_EVIDENCE_AGE_MS } from '@/lib/external-live/timing';
import {
  nativeClock as clock, nativeCurrentExternalBroadcast, nativeStreamAnchor as anchor, nativeTimestampMicros as micros,
} from '@/lib/streams/d1-multi-view-store';

type Platform = 'youtube' | 'twitch';
type Status = 'live' | 'scheduled' | 'ended';
type Param = string | number | null;
interface Statement { sql: string; params: Param[]; maxRows: number }

export interface NativeChipRow {
  rawName: string | null; reviewStatus: 'approved' | 'pending' | 'rejected';
  channelId: string | null; channelSlug: string | null; channelDisplayName: string | null; channelAvatarUrl: string | null;
  externalId: string | null; externalDisplayName: string | null; externalChannelUrl: string | null;
  externalPlatform: string | null; externalAvatarUrl: string | null; permanentPlatform: Platform | null;
  externalActivePlatform: Platform | null; externalActiveVideoId: string | null; externalActiveStatus: Status | null;
  externalActiveCheckedAt: string | null; externalLiveVerified: boolean;
  relatedPlatform: Platform | null; relatedVideoId: string | null; relatedStatus: Status | null;
}
export interface NativeChipHost { title: string; description: string | null; channelId: string; isClassified: boolean }
export interface NativeBriefRow {
  hostId: string; channelId: string | null; externalId: string | null;
  channelDisplayName: string | null; channelAvatarUrl: string | null;
  externalDisplayName: string | null; externalRawName: string | null; externalAvatarUrl: string | null;
}
export interface NativeUnclassifiedHost { id: string; title: string; description: string | null; channelId: string }
export interface NativeCandidateRow {
  kind: 'roster' | 'external'; externalStreamerId: string | null; streamId: string; platform: Platform;
  platformVideoId: string; title: string; thumbnailUrl: string | null; concurrentViewers: number | null;
  displayName: string; avatarUrl: string | null; channelId: string | null; slug: string | null; platformHandle: string | null;
}
export interface NativeSnapshotRow {
  source: 'roster' | 'external'; collaboratorRevision: string | null; status: string;
  concurrentViewers: number | null; title: string | null; thumbnailUrl: string | null;
  actualStartAt: string | null; actualEndAt: string | null; scheduledStartAt: string | null; updatedAt: string;
}

const utf8 = new TextEncoder();
const orgs = orgChannelSlugSqlList();
const WINDOW_MICROS = CO_BROADCAST_WINDOW_SECONDS * 1_000_000;
// effectiveStreamEndSql keeps its assumed six-hour broadcast length private.
const ASSUMED_BROADCAST_MICROS = 6 * 3600 * 1_000_000;
const evidenceFloor = `(strftime('%Y-%m-%dT%H:%M:%f','now','-${EXTERNAL_LIVE_MAX_EVIDENCE_AGE_MS / 1000} seconds')||'000Z')`;
const startMicros = (s: string) => micros(anchor(s));
const endMicros = (s: string) => `coalesce(${micros(`${s}.actual_end_at`)},${startMicros(s)}+${ASSUMED_BROADCAST_MICROS})`;
// Move whole seconds only, so the stored microseconds survive unchanged.
const shift = (value: string, seconds: number) =>
  `(strftime('%Y-%m-%dT%H:%M:%S',substr(${value},1,19),'${seconds >= 0 ? '+' : ''}${seconds} seconds')||substr(${value},20))`;
const octets = (value: string) => `length(CAST(${value} AS BLOB))`;
const bounded = (value: string, limit: number) => `CASE WHEN ${octets(value)}<=${limit} THEN ${value} END`;
// Join order is written out with CROSS JOIN and the intended index is named:
// without table statistics SQLite may otherwise start from a whole channel,
// every approved person or every ended stream.
const BY_STREAM = 'INDEXED BY public__stream_collaborator_stream_idx';
const BY_EVENT = 'INDEXED BY public__stream_event_stream_event_idx';
/** `COUNT(DISTINCT channel) <= max`, stopping at the first channel past the gate.
 * Deliberately unfiltered: hidden and unapproved members still count. */
const collabSized = (event: string) => `(SELECT count(*) FROM(SELECT DISTINCT zs.channel_id
  FROM public__stream_event_stream zm ${BY_EVENT} CROSS JOIN public__stream zs ON zs.id=zm.stream_id
  WHERE zm.event_id=${event} LIMIT ${COLLAB_EVENT_MAX_CHANNELS + 1}))<=${COLLAB_EVENT_MAX_CHANNELS}`;
const coBroadcast = (hostStart: string, hostEnd: string, otherStart: string, otherEnd: string) =>
  `${hostStart}<${otherEnd} AND ${otherStart}<${hostEnd} AND abs(${hostStart}-${otherStart})<=${WINDOW_MICROS}`;
const externalOrder = (e: string) => `(${e}.status='live') DESC,(${e}.status='scheduled') DESC,
  CASE WHEN ${e}.status='scheduled' THEN ${e}.scheduled_start_at END ASC NULLS LAST,
  coalesce(${e}.actual_start_at,${e}.scheduled_start_at,${e}.created_at) DESC`;
/** The state row belongs to one of the person's current approved accounts.
 * A plain correlated filter keeps the accounts view to that one person. */
const liveAccount = (person: string) => `EXISTS(SELECT 1 FROM app_external_live_accounts a
  WHERE a.external_streamer_id=${person} AND a.platform=q.platform AND a.account_key=q.account_key)`;

/** The chip query. Source ties (equal sort keys) have no defined order in
 * PostgreSQL; here they resolve by creation time and id so output is stable.
 * The related roster POV is chosen by the caller from `relatedSql` rows. */
function chipsSql(persisted: boolean, live: boolean): string {
  const b = (value: string, limit: number) => persisted ? bounded(value, limit) : value;
  const active = live ? `((ss.status<>'ended' AND EXISTS(SELECT 1 FROM public__external_streamer_live_state q
        WHERE q.external_streamer_id=x.id AND q.current_stream_id=e.id AND q.state='live' AND q.checked_at>${evidenceFloor}
          AND ${liveAccount('x.id')}))
      OR (ss.status='ended' AND e.expires_at>${clock} AND EXISTS(SELECT 1 FROM public__stream_collaborator k ${BY_STREAM}
        WHERE k.stream_id=ss.id AND k.external_streamer_id=x.id AND k.review_status<>'rejected'
          AND (e.id IN(k.external_youtube_stream_id,k.external_twitch_stream_id) OR e.detected_via_stream_id=ss.id))))`
    : `e.expires_at>${clock}`;
  // Expired or failed checks remove LIVE, not the known platform of this host's
  // POV. The last fallback is the primary account, else the secondary one.
  const account = (match: string) => `(SELECT a.platform FROM app_external_live_accounts a
        WHERE a.external_streamer_id=x.id AND a.platform${match}x.platform)`;
  const permanent = live ? `CASE WHEN ss.status<>'ended' THEN coalesce(ext.platform,
      (SELECT q.platform FROM public__external_streamer_live_state q
        CROSS JOIN public__external_stream lb ON lb.id=q.current_stream_id AND lb.external_streamer_id=x.id AND lb.platform=q.platform
        CROSS JOIN public__stream_collaborator lc ${BY_STREAM} ON lc.stream_id=?1 AND lc.external_streamer_id=x.id
          AND lc.review_status<>'rejected' AND lb.id IN(lc.external_youtube_stream_id,lc.external_twitch_stream_id)
        WHERE q.external_streamer_id=x.id AND q.checked_at IS NOT NULL AND ${liveAccount('x.id')}
        ORDER BY lb.actual_start_at DESC NULLS LAST,lb.created_at DESC,(q.platform=x.platform) DESC LIMIT 1),
      ${account('=')},${account('<>')}) END` : 'NULL';
  return `
    WITH ss AS(SELECT s.id,s.channel_id,s.status,${startMicros('s')} AS a0,${endMicros('s')} AS a1
      FROM public__stream s WHERE s.id=?1),
    chip_rows AS(
      -- LLM roster rows (approved or pending) and external rows, in one pass.
      -- External rows take the person's review status unless their own row is
      -- rejected (a credit, an absence, a mislinked name), which hides it.
      SELECT sc.id AS row_id,sc.raw_name,
        CASE WHEN sc.external_streamer_id IS NULL THEN sc.review_status ELSE person.review_status END AS review_status,
        sc.confidence,sc.created_at,CASE WHEN sc.external_streamer_id IS NULL THEN sc.matched_channel_id END AS channel_id,
        sc.external_streamer_id,1 AS source_priority
      FROM public__stream_collaborator sc ${BY_STREAM}
        LEFT JOIN public__external_streamer person ON person.id=sc.external_streamer_id
      WHERE sc.stream_id=?1 AND CASE WHEN sc.external_streamer_id IS NULL
        THEN sc.matched_channel_id IS NOT NULL AND sc.review_status IN('approved','pending')
        ELSE person.id IS NOT NULL AND sc.review_status<>'rejected' END
      UNION ALL
      -- Same-event co-broadcasts of a collab-sized event.
      SELECT co.id,NULL,'approved',1.0,co.created_at,co.channel_id,NULL,2
      FROM ss CROSS JOIN public__stream_event_stream hm ON hm.stream_id=ss.id AND ${collabSized('hm.event_id')}
        CROSS JOIN public__stream_event_stream m ${BY_EVENT} ON m.event_id=hm.event_id AND m.stream_id<>ss.id
        CROSS JOIN public__stream co ON co.id=m.stream_id CROSS JOIN public__channel cc ON cc.id=co.channel_id
      WHERE co.channel_id<>ss.channel_id AND ${nativeVisibleStreamWhere('co', 'cc')} AND cc.slug NOT IN ${orgs}
        AND ${coBroadcast('ss.a0', 'ss.a1', startMicros('co'), endMicros('co'))}
    ),
    -- One row per roster channel or external person. The first name is the
    -- smallest (priority, created_at, id) key among rows that carry a name;
    -- the key prefix is 1 + 27 + 36 characters wide.
    final AS(
      SELECT substr(min(source_priority||created_at||row_id||raw_name),65) AS raw_name,
        CASE WHEN max(review_status='approved') THEN 'approved' ELSE 'pending' END AS review_status,
        max(confidence) AS confidence,min(created_at) AS created_at,channel_id,external_streamer_id
      FROM chip_rows GROUP BY channel_id,external_streamer_id
    )
    SELECT ${b('f.raw_name', 256)} AS rawName,f.review_status AS reviewStatus,c.id AS channelId,
      ${b('c.slug', 256)} AS channelSlug,${b('c.display_name', 256)} AS channelDisplayName,${b('c.avatar_url', 512)} AS channelAvatarUrl,
      x.id AS externalId,${b('x.display_name', 256)} AS externalDisplayName,${b('x.channel_url', 512)} AS externalChannelUrl,
      ${b('x.platform', 32)} AS externalPlatform,${b('x.avatar_url', 512)} AS externalAvatarUrl,
      ${permanent} AS permanentPlatform,
      ext.platform AS externalActivePlatform,${b('ext.platform_video_id', 128)} AS externalActiveVideoId,
      ext.status AS externalActiveStatus,ext.last_polled_at AS externalActiveCheckedAt,
      coalesce(ext.last_polled_at>${evidenceFloor},0) AS externalLiveVerified
    FROM final f LEFT JOIN ss ON true
      LEFT JOIN public__channel c ON c.id=f.channel_id AND ${visibleChannelWhere('c')} AND c.slug NOT IN ${orgs}
      LEFT JOIN public__external_streamer x ON x.id=f.external_streamer_id AND x.review_status='approved'
      LEFT JOIN public__external_stream ext ON ext.id=(SELECT e.id FROM public__external_stream e
        WHERE e.external_streamer_id=x.id AND ${active} ORDER BY ${externalOrder('e')},e.id LIMIT 1)
    WHERE f.external_streamer_id IS NULL OR x.id IS NOT NULL
    ORDER BY (f.review_status='approved') DESC,f.confidence DESC,f.created_at ASC,
      f.channel_id IS NULL,f.channel_id,f.external_streamer_id
    LIMIT ?2`;
}

/** Visible streams of possible chip channels that start within the window of
 * the host anchor. Three index ranges cover the three anchor columns, so a
 * channel's whole history is never read. `channels` is a superset of the chip
 * channels: matched LLM rows plus every member of a collab-sized event. */
const relatedSql = (() => {
  const range = (index: string, on: string, where: string) => `
    SELECT p.id,p.channel_id AS channelId,p.platform,p.platform_video_id AS platformVideoId,p.status,
      abs(${startMicros('p')}-win.a0) AS distance,
      EXISTS(SELECT 1 FROM public__stream_event_stream pm WHERE pm.stream_id=p.id AND pm.event_id=win.event_id) AS sharesEvent
    FROM win CROSS JOIN public__stream p INDEXED BY ${index} ON ${on}
    WHERE ${where}p.is_hidden=false AND p.id<>win.id AND p.channel_id IN(SELECT channel_id FROM channels)`;
  return `
    WITH ss AS MATERIALIZED(SELECT s.id,${anchor('s')} AS anchor_at,${startMicros('s')} AS a0,
        (SELECT hm.event_id FROM public__stream_event_stream hm WHERE hm.stream_id=s.id) AS event_id,
        (SELECT hm.event_id FROM public__stream_event_stream hm WHERE hm.stream_id=s.id AND ${collabSized('hm.event_id')}) AS collab_event_id
      FROM public__stream s WHERE s.id=?1),
    channels AS MATERIALIZED(
      SELECT sc.matched_channel_id AS channel_id FROM public__stream_collaborator sc ${BY_STREAM}
      WHERE sc.stream_id=?1 AND sc.external_streamer_id IS NULL AND sc.matched_channel_id IS NOT NULL
        AND sc.review_status IN('approved','pending')
      UNION
      SELECT co.channel_id FROM ss CROSS JOIN public__stream_event_stream m ${BY_EVENT} ON m.event_id=ss.collab_event_id
        CROSS JOIN public__stream co ON co.id=m.stream_id
    ),
    win AS MATERIALIZED(SELECT ss.id,ss.a0,ss.event_id,${shift('ss.anchor_at', -CO_BROADCAST_WINDOW_SECONDS)} AS lo,
        ${shift('ss.anchor_at', CO_BROADCAST_WINDOW_SECONDS)} AS hi
      FROM ss WHERE EXISTS(SELECT 1 FROM channels))
    ${range('public__stream_actual_start_idx', 'p.actual_start_at BETWEEN win.lo AND win.hi', '')}
    UNION ALL${range('public__stream_status_scheduled_idx', "p.status IN('scheduled','live','ended') AND p.scheduled_start_at BETWEEN win.lo AND win.hi", 'p.actual_start_at IS NULL AND ')}
    UNION ALL${range('public__stream_created_at_id_idx', 'p.created_at BETWEEN win.lo AND win.hi', 'p.actual_start_at IS NULL AND p.scheduled_start_at IS NULL AND ')}`;
})();
interface RelatedRow { id: string; channelId: string; platform: Platform; platformVideoId: string; status: Status; distance: number; sharesEvent: number }
/** Shared event, then live, then scheduled, then the nearest anchor; id breaks source ties. */
function preferRelated(a: RelatedRow, b: RelatedRow): boolean {
  if (a.sharesEvent !== b.sharesEvent) return a.sharesEvent > b.sharesEvent;
  if ((a.status === 'live') !== (b.status === 'live')) return a.status === 'live';
  if ((a.status === 'scheduled') !== (b.status === 'scheduled')) return a.status === 'scheduled';
  if (a.distance !== b.distance) return a.distance < b.distance;
  return a.id < b.id;
}

const hostSql = `
  SELECT s.title,s.description,s.channel_id AS channelId,(k.stream_id IS NOT NULL) AS isClassified
  FROM public__stream s LEFT JOIN public__stream_classification k ON k.stream_id=s.id WHERE s.id=?1`;

/** Partner rows per card. The UNION of the source is applied by the caller,
 * which also fixes the order of rows the source leaves unordered. */
const briefsSql = `
  WITH hs AS MATERIALIZED(SELECT s.id,s.channel_id,${startMicros('s')} AS a0,${endMicros('s')} AS a1
    FROM json_each(?1) j CROSS JOIN public__stream s ON s.id=j.value),
  he AS MATERIALIZED(SELECT hs.id AS host_id,hs.channel_id,hs.a0,hs.a1,m.event_id
    FROM hs CROSS JOIN public__stream_event_stream m ON m.stream_id=hs.id),
  -- Only collab-sized events contribute partners, so larger ones are never expanded.
  ev AS MATERIALIZED(SELECT d.event_id FROM(SELECT DISTINCT event_id FROM he) d WHERE ${collabSized('d.event_id')}),
  members AS MATERIALIZED(
    SELECT m.event_id,co.id,co.channel_id,${startMicros('co')} AS b0,${endMicros('co')} AS b1,cc.display_name,cc.avatar_url
    FROM ev CROSS JOIN public__stream_event_stream m ${BY_EVENT} ON m.event_id=ev.event_id
      CROSS JOIN public__stream co ON co.id=m.stream_id CROSS JOIN public__channel cc ON cc.id=co.channel_id
    WHERE ${nativeVisibleStreamWhere('co', 'cc')} AND cc.slug NOT IN ${orgs}
  )
  -- Approved LLM roster rows and approved external people, in one pass.
  SELECT hs.id AS hostId,c.id AS channelId,x.id AS externalId,c.display_name AS channelDisplayName,c.avatar_url AS channelAvatarUrl,
    x.display_name AS externalDisplayName,x.raw_name AS externalRawName,x.avatar_url AS externalAvatarUrl
  FROM hs CROSS JOIN public__stream_collaborator sc ${BY_STREAM} ON sc.stream_id=hs.id
    LEFT JOIN public__channel c ON c.id=sc.matched_channel_id AND sc.review_status='approved'
      AND sc.matched_channel_id<>hs.channel_id AND ${visibleChannelWhere('c')} AND c.slug NOT IN ${orgs}
    LEFT JOIN public__external_streamer x ON x.id=sc.external_streamer_id AND sc.review_status<>'rejected' AND x.review_status='approved'
  WHERE c.id IS NOT NULL OR x.id IS NOT NULL
  UNION ALL
  -- Same-event co-broadcasts.
  SELECT he.host_id,mb.channel_id,NULL,mb.display_name,mb.avatar_url,NULL,NULL,NULL
  FROM he CROSS JOIN members mb ON mb.event_id=he.event_id AND mb.id<>he.host_id
  WHERE mb.channel_id<>he.channel_id AND ${coBroadcast('he.a0', 'he.a1', 'mb.b0', 'mb.b1')}`;

const unclassifiedSql = `
  SELECT s.id AS id,s.title,s.description,s.channel_id AS channelId
  FROM json_each(?1) j CROSS JOIN public__stream s ON s.id=j.value
    LEFT JOIN public__stream_classification k ON k.stream_id=s.id
  WHERE k.stream_id IS NULL`;

const refreshHostSql = `
  SELECT s.status,EXISTS(SELECT 1 FROM public__stream_classification k WHERE k.stream_id=s.id) AS isClassified
  FROM public__stream s CROSS JOIN public__channel c ON c.id=s.channel_id
  WHERE s.id=?1 AND ${nativeVisibleStreamWhere('s', 'c')} LIMIT 1`;

/** Live tiles for already-chosen chips: exact (owner, platform, video) keys only. */
function candidatesSql(): string {
  const handle = "CASE WHEN es.platform=x.secondary_platform THEN x.secondary_handle ELSE x.platform_handle END";
  const current = externalLiveEnabled()
    ? `EXISTS(SELECT 1 FROM public__stream_collaborator sc ${BY_STREAM}
        WHERE sc.stream_id=?3 AND sc.external_streamer_id=x.id AND sc.review_status<>'rejected' AND ${nativeCurrentExternalBroadcast()})`
    : `es.expires_at>${clock}`;
  return `
    SELECT kind,externalStreamerId,streamId,platform,platformVideoId,title,thumbnailUrl,concurrentViewers,
      displayName,avatarUrl,channelId,slug,platformHandle
    FROM(
      SELECT 'roster' AS kind,NULL AS externalStreamerId,s.id AS streamId,s.platform AS platform,s.platform_video_id AS platformVideoId,
        substr(s.title,1,128) AS title,${bounded('s.thumbnail_url', 512)} AS thumbnailUrl,
        s.concurrent_viewers AS concurrentViewers,substr(c.display_name,1,64) AS displayName,
        ${bounded('c.avatar_url', 512)} AS avatarUrl,c.id AS channelId,c.slug AS slug,
        -- One row per stream: the first bounded handle, none last.
        (SELECT min(${bounded('l.platform_handle', 128)}) FROM public__channel_platform_link l
          WHERE l.channel_id=c.id AND l.platform=s.platform) AS platformHandle
      FROM json_each(?1) j CROSS JOIN public__stream s INDEXED BY public__stream_platform_video_unique
          ON s.platform=json_extract(j.value,'$[1]') AND s.platform_video_id=json_extract(j.value,'$[2]')
            AND s.channel_id=json_extract(j.value,'$[0]')
        CROSS JOIN public__channel c ON c.id=s.channel_id
      WHERE s.status='live' AND ${nativeVisibleStreamWhere('s', 'c')}
        AND ${octets('s.platform_video_id')}<=128 AND ${octets('c.slug')}<=256
      UNION ALL
      SELECT 'external',x.id,es.id,es.platform,es.platform_video_id,
        substr(coalesce(es.title,''),1,128),${bounded('es.thumbnail_url', 512)},
        NULL,substr(coalesce(x.display_name,x.raw_name),1,64),${bounded('x.avatar_url', 512)},NULL,NULL,
        ${bounded(handle, 128)}
      FROM json_each(?2) j CROSS JOIN public__external_stream es INDEXED BY public__external_stream_platform_video_unique
          ON es.platform=json_extract(j.value,'$[1]') AND es.platform_video_id=json_extract(j.value,'$[2]')
            AND es.external_streamer_id=json_extract(j.value,'$[0]')
        CROSS JOIN public__external_streamer x ON x.id=es.external_streamer_id
      WHERE x.review_status='approved' AND es.status='live' AND ${current}
        AND ${octets('es.platform_video_id')}<=128
        AND NOT EXISTS(SELECT 1 FROM public__stream dup WHERE dup.platform=es.platform AND dup.platform_video_id=es.platform_video_id)
    ) ORDER BY (kind='roster') DESC,displayName,streamId LIMIT ?4`;
}

/** The status row plus, when requested, the bounded inputs of the collaborator
 * revision. The MD5 itself is computed here: SQLite has no md5(). */
function snapshotSql(revision: boolean): string {
  const chips = `(SELECT json_group_array(json(v)) FROM(
      SELECT json_object('id',k.id,'raw_name',k.raw_name,'review_status',k.review_status,
        'matched_channel_id',k.matched_channel_id,'external_streamer_id',k.external_streamer_id,'external_review',p.review_status,
        'external_povs',json((SELECT json_group_array(json(v)) FROM(
          SELECT json_object('id',e.id,'status',e.status,'platform_video_id',e.platform_video_id,'actual_start_at',e.actual_start_at,
            'scheduled_start_at',e.scheduled_start_at,'unexpired',e.expires_at>${clock}) AS v
          FROM public__external_stream e WHERE e.external_streamer_id=k.external_streamer_id
          ORDER BY e.created_at DESC,e.id LIMIT 8))),
        'roster_povs',json((SELECT json_group_array(json(v)) FROM(
          SELECT json_object('id',r.id,'status',r.status,'is_hidden',r.is_hidden,'actual_start_at',r.actual_start_at,
            'scheduled_start_at',r.scheduled_start_at) AS v
          FROM public__stream r INDEXED BY public__stream_channel_status_idx
          WHERE r.channel_id=k.matched_channel_id AND r.status IN('live','scheduled')
          ORDER BY (r.status='live') DESC,r.actual_start_at DESC NULLS LAST,r.id LIMIT 8)))) AS v
      FROM public__stream_collaborator k ${BY_STREAM} LEFT JOIN public__external_streamer p ON p.id=k.external_streamer_id
      WHERE k.stream_id=s.id ORDER BY k.created_at,k.id LIMIT 24))`;
  // The source takes any 32 members; here it is the 32 earliest rows of the event.
  const members = `(SELECT json_group_array(json(v)) FROM(
      SELECT json_object('event_id',m.event_id,'stream_id',m.stream_id,'status',r.status,'is_hidden',r.is_hidden) AS v
      FROM public__stream_event_stream m ${BY_EVENT} CROSS JOIN public__stream r ON r.id=m.stream_id
      WHERE m.event_id=(SELECT h.event_id FROM public__stream_event_stream h WHERE h.stream_id=s.id)
      ORDER BY m.rowid LIMIT 32))`;
  const inputs = revision
    ? `${chips} AS chips,${members} AS members,
        EXISTS(SELECT 1 FROM public__stream_classification k WHERE k.stream_id=s.id) AS classified`
    : 'NULL AS chips,NULL AS members,NULL AS classified';
  return `
    SELECT source,status,concurrentViewers,title,thumbnailUrl,actualStartAt,actualEndAt,scheduledStartAt,updatedAt,
      chips,members,classified
    FROM(
      SELECT 'roster' AS source,s.status AS status,s.concurrent_viewers AS concurrentViewers,s.title AS title,
        s.thumbnail_url AS thumbnailUrl,s.actual_start_at AS actualStartAt,s.actual_end_at AS actualEndAt,
        s.scheduled_start_at AS scheduledStartAt,s.updated_at AS updatedAt,0 AS priority,
        ${inputs}
      FROM public__stream s INDEXED BY public__stream_platform_video_unique CROSS JOIN public__channel c ON c.id=s.channel_id
      WHERE s.platform=?1 AND s.platform_video_id=?2 AND ${nativeVisibleStreamWhere('s', 'c')}
      UNION ALL
      SELECT 'external',es.status,NULL,es.title,es.thumbnail_url,es.actual_start_at,es.actual_end_at,
        es.scheduled_start_at,es.updated_at,1,NULL,NULL,NULL
      FROM public__external_stream es INDEXED BY public__external_stream_platform_video_unique
        CROSS JOIN public__external_streamer x ON x.id=es.external_streamer_id
      WHERE es.platform=?1 AND es.platform_video_id=?2 AND es.expires_at>${clock} AND x.review_status='approved'
    ) ORDER BY priority LIMIT 1`;
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
const byteOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** PostgreSQL's `jsonb::text`: keys by length then bytes, `": "` and `", "`. */
function jsonbText(value: Json): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(jsonbText).join(', ')}]`;
  return `{${Object.keys(value)
    .sort((a, b) => utf8.encode(a).length - utf8.encode(b).length || byteOrder(a, b))
    .map((key) => `${JSON.stringify(key)}: ${jsonbText(value[key]!)}`).join(', ')}}`;
}
/** `row_to_json(timestamptz)` in a UTC session: trimmed fraction, `+00:00`. */
function jsonTimestamp(value: unknown): string | null {
  if (value == null) return null;
  const text = String(value), fraction = text.slice(20, 26).replace(/0+$/, '');
  return `${text.slice(0, 19)}${fraction ? `.${fraction}` : ''}+00:00`;
}
type Pov = Record<string, string | number | null>;
const byId = <T extends { id: string }>(rows: T[]) => rows.sort((a, b) => byteOrder(a.id, b.id));
/** jsonb_agg over no rows is SQL NULL, never an empty array. */
const aggregate = <T>(rows: T[] | null | undefined, map: (row: T) => Json): Json =>
  rows?.length ? rows.map(map) : null;
function collaboratorRevision(chipsJson: string, membersJson: string, classified: unknown): string {
  const chips = byId(JSON.parse(chipsJson) as Array<Record<string, string | null> & { id: string; external_povs: Pov[]; roster_povs: Pov[] }>);
  const members = (JSON.parse(membersJson) as Array<Record<string, string | number>>)
    .sort((a, b) => byteOrder(String(a.stream_id), String(b.stream_id)));
  const document: Json = [
    aggregate(chips, (chip) => ({
      id: chip.id, raw_name: chip.raw_name!, review_status: chip.review_status!,
      matched_channel_id: chip.matched_channel_id ?? null, external_streamer_id: chip.external_streamer_id ?? null,
      external_review: chip.external_review ?? null,
      external_povs: aggregate(byId(chip.external_povs as Array<Pov & { id: string }>), (pov) => ({
        id: pov.id, status: pov.status!, platform_video_id: pov.platform_video_id!,
        actual_start_at: jsonTimestamp(pov.actual_start_at), scheduled_start_at: jsonTimestamp(pov.scheduled_start_at),
        unexpired: Boolean(pov.unexpired),
      })),
      roster_povs: aggregate(byId(chip.roster_povs as Array<Pov & { id: string }>), (pov) => ({
        id: pov.id, status: pov.status!, is_hidden: Boolean(pov.is_hidden),
        actual_start_at: jsonTimestamp(pov.actual_start_at), scheduled_start_at: jsonTimestamp(pov.scheduled_start_at),
      })),
    })),
    aggregate(members, (member) => ({
      event_id: String(member.event_id), stream_id: String(member.stream_id),
      status: String(member.status), is_hidden: Boolean(member.is_hidden),
    })),
    Boolean(classified),
  ];
  return createHash('md5').update(jsonbText(document)).digest('hex');
}
/** The PostgreSQL driver returns timestamptz as text; callers parse that exact form. */
function sourceTimestamp(value: string | null): string | null {
  if (value == null) return null;
  const fraction = value.slice(20, 26).replace(/0+$/, '');
  return `${value.slice(0, 10)} ${value.slice(11, 19)}${fraction ? `.${fraction}` : ''}+00`;
}

/** Read-only collaborator lookups. Every read is one batch that is never replayed. */
export function createD1CollabReadStore(binding: NativeWebBinding) {
  async function read(statements: Statement[], maxBytes: number): Promise<unknown[][]> {
    if (utf8.encode(JSON.stringify(statements.map((s) => s.params))).byteLength > 65536) {
      throw new Error('Collaborator read input exceeds 64KiB');
    }
    return withD1YouTubeCommit(5000, async () => {
      const receipts = await binding.batch(statements.map((s) => binding.prepare(s.sql).bind(...s.params)));
      if (!Array.isArray(receipts) || receipts.length !== statements.length
        || utf8.encode(JSON.stringify(receipts)).byteLength > maxBytes) {
        throw new Error('Invalid or over-bound collaborator read receipt');
      }
      return receipts.map((receipt, i) => {
        if (receipt?.success !== true || !Array.isArray(receipt.results) || receipt.results.length > statements[i]!.maxRows
          || !Number.isSafeInteger(receipt.meta?.rows_read) || receipt.meta.rows_read < 0 || receipt.meta?.rows_written !== 0
          || !Number.isSafeInteger(receipt.meta?.size_after) || receipt.meta.size_after < 0) {
          throw new Error('Invalid collaborator read receipt');
        }
        return receipt.results as unknown[];
      });
    }, currentQueryAbortSignal());
  }
  return {
    /** Chip rows in the source projection; the host row only for render-time inference. */
    async collaborators(streamId: string, options: { persistedOnly: boolean; limit: number | null }):
      Promise<{ host: NativeChipHost[]; rows: NativeChipRow[] }> {
      const id = nativePublicIdentity(streamId), limit = options.limit ?? -1;
      const statements: Statement[] = [
        { sql: chipsSql(options.persistedOnly, externalLiveEnabled()), params: [id, limit], maxRows: options.limit ?? 100000 },
        { sql: relatedSql, params: [id], maxRows: 100000 },
      ];
      if (!options.persistedOnly) statements.push({ sql: hostSql, params: [id], maxRows: 1 });
      const [chips, related, host] = await read(statements, 2 * 1024 * 1024);
      const best = new Map<string, RelatedRow>();
      for (const row of related as RelatedRow[]) {
        const current = best.get(row.channelId);
        if (!current || preferRelated(row, current)) best.set(row.channelId, row);
      }
      type Raw = Omit<NativeChipRow, 'externalLiveVerified' | 'relatedPlatform' | 'relatedVideoId' | 'relatedStatus'> & { externalLiveVerified: number };
      return {
        host: ((host ?? []) as Array<Omit<NativeChipHost, 'isClassified'> & { isClassified: number }>)
          .map((row) => ({ ...row, isClassified: Boolean(row.isClassified) })),
        rows: (chips as Raw[]).map((row) => {
          const pov = row.channelId == null ? undefined : best.get(row.channelId);
          const video = pov?.platformVideoId ?? null;
          return {
            ...row,
            externalActiveCheckedAt: sourceTimestamp(row.externalActiveCheckedAt),
            externalLiveVerified: Boolean(row.externalLiveVerified),
            relatedPlatform: pov?.platform ?? null,
            relatedVideoId: options.persistedOnly && video != null && utf8.encode(video).length > 128 ? null : video,
            relatedStatus: pov?.status ?? null,
          };
        }),
      };
    },
    /** Partner rows for many cards plus the hosts the classifier has not reached. */
    async briefs(streamIds: string[]): Promise<{ rows: NativeBriefRow[]; unclassifiedHosts: NativeUnclassifiedHost[] }> {
      const ids = JSON.stringify(streamIds.map(nativePublicIdentity));
      const [rows, unclassifiedHosts] = await read([
        { sql: briefsSql, params: [ids], maxRows: 100000 },
        { sql: unclassifiedSql, params: [ids], maxRows: streamIds.length },
      ], 2 * 1024 * 1024);
      // UNION semantics: one row per (host, channel or person), in a fixed order.
      const key = (row: NativeBriefRow) => `${row.hostId}|${row.channelId == null ? `~${row.externalId}` : row.channelId}`;
      const distinct = new Map<string, NativeBriefRow>();
      for (const row of rows as NativeBriefRow[]) if (!distinct.has(key(row))) distinct.set(key(row), row);
      return {
        rows: [...distinct.entries()].sort(([a], [b]) => byteOrder(a, b)).map(([, row]) => row),
        unclassifiedHosts: unclassifiedHosts as NativeUnclassifiedHost[],
      };
    },
    async refreshHost(streamId: string): Promise<Array<{ status: Status; isClassified: boolean }>> {
      const [rows] = await read([{ sql: refreshHostSql, params: [nativePublicIdentity(streamId)], maxRows: 1 }], 4096);
      return (rows as Array<{ status: Status; isClassified: number }>)
        .map((row) => ({ status: row.status, isClassified: Boolean(row.isClassified) }));
    },
    async liveCandidates(
      streamId: string,
      roster: Array<{ channelId: string; platform: Platform; platformVideoId: string }>,
      external: Array<{ externalId: string; platform: Platform; platformVideoId: string }>,
      limit: number,
    ): Promise<NativeCandidateRow[]> {
      const key = (owner: string, platform: Platform, video: string) => {
        if ((platform !== 'youtube' && platform !== 'twitch') || typeof video !== 'string') throw new Error('Invalid collaborator candidate');
        return [nativePublicIdentity(owner), platform, video];
      };
      const [rows] = await read([{
        sql: candidatesSql(),
        params: [
          JSON.stringify(roster.map((c) => key(c.channelId, c.platform, c.platformVideoId))),
          JSON.stringify(external.map((c) => key(c.externalId, c.platform, c.platformVideoId))),
          nativePublicIdentity(streamId), limit,
        ],
        maxRows: limit,
      }], 131072);
      return rows as NativeCandidateRow[];
    },
    async snapshot(platform: Platform, videoId: string, revision: boolean): Promise<NativeSnapshotRow[]> {
      if ((platform !== 'youtube' && platform !== 'twitch') || typeof videoId !== 'string') throw new Error('Invalid snapshot key');
      const [rows] = await read([{ sql: snapshotSql(revision), params: [platform, videoId], maxRows: 1 }], 262144);
      return (rows as Array<Omit<NativeSnapshotRow, 'collaboratorRevision'> & { chips: string | null; members: string | null; classified: number | null }>)
        .map(({ chips, members, classified, ...row }) => ({
          source: row.source,
          collaboratorRevision: revision && row.source === 'roster' ? collaboratorRevision(chips!, members!, classified) : null,
          status: row.status, concurrentViewers: row.concurrentViewers, title: row.title, thumbnailUrl: row.thumbnailUrl,
          actualStartAt: sourceTimestamp(row.actualStartAt), actualEndAt: sourceTimestamp(row.actualEndAt),
          scheduledStartAt: sourceTimestamp(row.scheduledStartAt), updatedAt: sourceTimestamp(row.updatedAt)!,
        }));
    },
  };
}

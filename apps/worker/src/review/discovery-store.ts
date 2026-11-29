import { admissionStartedAt, resolveYouTubeDailyQuotaLimit, YouTubeDispatchAuthorization, YouTubeClient, type YouTubeAdmissionReceipt } from '@tsukimi/platform';
import type postgres from 'postgres';
import { sql as statement, executeYouTubeCommit } from '@tsukimi/db';
import { db } from '../lib/db';
import { createDiscoveryService, type Bundle, type Identity } from './discovery';

/** Filter public observations in SQL; never export the external registry. */
export async function readDiscovery(sql:postgres.Sql,id:string,suspects:string[],peerId:string|null=null):Promise<Bundle|null> {
  return sql.begin('read only',async tx=>{
    await tx`SET LOCAL statement_timeout='3s'`;
    const [row]=await tx`WITH host AS (
      SELECT s.*,ARRAY(SELECT a FROM unnest(c.aliases) a WHERE length(a) BETWEEN 2 AND 40 LIMIT 8) AS aliases
      FROM public.stream s JOIN public.channel c ON c.id=s.channel_id
      WHERE s.id=${id} AND NOT s.is_hidden AND c.is_active AND c.review_status='approved'
        AND (${peerId}::uuid IS NULL OR cardinality(${suspects}::uuid[])=1)
        AND coalesce(s.actual_start_at,s.scheduled_start_at) BETWEEN now()-interval '24 hours' AND now()+interval '24 hours'
        AND s.status IN ('live','scheduled','ended')
    ), peers AS (
      SELECT p.id,left(p.platform_video_id,64) AS platform_video_id,left(p.title,256) AS title,p.updated_at,
        CASE WHEN p.title_observed_hash=md5(p.title) THEN p.title_observed_at END AS title_observed_at,
        p.platform,p.actual_start_at,p.actual_end_at,p.status,length(p.title)>256 AS title_truncated,
        EXISTS(SELECT 1 FROM public.stream_event_stream hm
          JOIN public.stream_event_stream pm ON pm.event_id=hm.event_id AND pm.stream_id=p.id
          WHERE hm.stream_id=h.id
            AND (SELECT count(DISTINCT es.channel_id) FROM public.stream_event_stream em
              JOIN public.stream es ON es.id=em.stream_id WHERE em.event_id=hm.event_id) BETWEEN 2 AND 6
            AND NOT EXISTS(SELECT 1 FROM public.stream_event_stream em JOIN public.stream es ON es.id=em.stream_id
              WHERE em.event_id=hm.event_id AND es.id NOT IN(h.id,p.id) AND es.channel_id IN(h.channel_id,p.channel_id))
        ) AS same_session
      FROM public.stream p JOIN public.channel c ON c.id=p.channel_id CROSS JOIN host h
      WHERE p.id<>h.id AND p.channel_id<>h.channel_id AND NOT p.is_hidden AND c.is_active AND c.review_status='approved'
        AND (${peerId}::uuid IS NULL OR p.id=${peerId}::uuid)
        AND coalesce(p.actual_start_at,p.scheduled_start_at) BETWEEN coalesce(h.actual_start_at,h.scheduled_start_at)-interval '3 hours'
          AND coalesce(h.actual_start_at,h.scheduled_start_at)+interval '3 hours'
        AND (EXISTS(SELECT 1 FROM public.stream_collaborator sc WHERE sc.stream_id=h.id
            AND sc.matched_channel_id=p.channel_id AND sc.review_status='approved')
          OR public.reverse_collaborator_mentions(p.title,h.aliases))
      ORDER BY coalesce(p.actual_start_at,p.scheduled_start_at) DESC LIMIT 7
    ), peer_bindings AS MATERIALIZED (
      -- Normalize ALL approved mappings on the selected peers before any
      -- identity/excerpt/output limit; roster and external identities both count.
      SELECT sc.*,e.aliases AS identity_aliases,
        CASE WHEN e.id IS NOT NULL THEN 'external:'||e.id ELSE 'channel:'||c.id END AS identity_key,
        regexp_replace(regexp_replace(lower(normalize(sc.raw_name,NFKC)),
          '[[:space:]]|'||chr(65279),'','g'),'(先輩|さん|ちゃん|くん|君|様|さま)$','') AS name_key
      FROM peers p JOIN public.stream_collaborator sc ON sc.stream_id=p.id
      LEFT JOIN public.external_streamer e ON e.id=sc.external_streamer_id AND e.review_status='approved'
      LEFT JOIN public.channel c ON c.id=sc.matched_channel_id AND c.review_status='approved'
      WHERE sc.review_status='approved' AND (e.id IS NOT NULL OR c.id IS NOT NULL)
    ), peer_names AS (
      SELECT sc.external_streamer_id,jsonb_path_query_array(jsonb_agg(DISTINCT jsonb_build_object('videoId',p.platform_video_id,'title',p.title,
        'observedAt',p.updated_at,'streamId',p.id,'platform',p.platform,'rawName',left(sc.raw_name,40),
        'titleObservedAt',p.title_observed_at,
        'identityUnambiguous',length(sc.raw_name)<=40 AND NOT EXISTS(SELECT 1 FROM peer_bindings collision
          WHERE collision.stream_id=sc.stream_id AND collision.name_key=sc.name_key
            AND collision.identity_key<>sc.identity_key),
        'hostAliasUnambiguous',ARRAY(SELECT NOT EXISTS(SELECT 1 FROM peer_bindings collision
          WHERE collision.stream_id=p.id AND collision.identity_key<>'channel:'||h.channel_id
            AND collision.name_key=regexp_replace(regexp_replace(lower(normalize(a.alias,NFKC)),
              '[[:space:]]|'||chr(65279),'','g'),'(先輩|さん|ちゃん|くん|君|様|さま)$',''))
          FROM unnest(h.aliases) WITH ORDINALITY AS a(alias,ord) ORDER BY a.ord),
        'titleTruncated',p.title_truncated,'start',p.actual_start_at,'end',p.actual_end_at,'status',p.status,
        'sameSession',p.same_session)),'$[0 to 1]') AS evidence
      FROM peers p JOIN peer_bindings sc ON sc.stream_id=p.id CROSS JOIN host h
      WHERE sc.identity_key='external:'||sc.external_streamer_id
        AND public.reverse_collaborator_mentions(p.title,ARRAY[sc.raw_name]||sc.identity_aliases)
      GROUP BY sc.external_streamer_id
    ), recent AS (
      SELECT jsonb_build_object('identity',jsonb_build_object('id',e.id,'name',left(coalesce(e.display_name,e.raw_name),64),
        'youtube',CASE WHEN e.platform='youtube' THEN left(e.platform_channel_id,64) WHEN e.secondary_platform='youtube' THEN left(e.secondary_channel_id,64) END),
        'platform',es.platform,'peer',coalesce(pn.evidence,'[]'::jsonb),
        'video',jsonb_build_object('id',left(es.platform_video_id,64),'channelId',CASE WHEN e.platform='youtube' THEN left(e.platform_channel_id,64) ELSE left(e.secondary_channel_id,64) END,
        'title',coalesce(left(es.title,256),''),
        'start',coalesce(es.actual_start_at,es.scheduled_start_at),'startKind',CASE WHEN es.actual_start_at IS NOT NULL THEN 'actual' ELSE 'scheduled' END,
        'end',es.actual_end_at,
        'status',es.status,'observedAt',es.last_polled_at,'public',true)
        ||public.reverse_collaborator_excerpt(es.description,h.aliases)) AS item
      FROM public.external_stream es JOIN public.external_streamer e ON e.id=es.external_streamer_id
      CROSS JOIN host h LEFT JOIN peer_names pn ON pn.external_streamer_id=e.id
      WHERE ${peerId}::uuid IS NULL AND e.review_status='approved' AND es.platform IN ('youtube','twitch') AND es.last_polled_at>now()-interval '2 days'
        AND NOT EXISTS(SELECT 1 FROM public.stream_collaborator rejected WHERE rejected.stream_id=h.id
          AND rejected.external_streamer_id=e.id AND rejected.review_status='rejected')
        AND coalesce(es.actual_start_at,es.scheduled_start_at) BETWEEN coalesce(h.actual_start_at,h.scheduled_start_at)-interval '6 hours'
          AND coalesce(h.actual_start_at,h.scheduled_start_at)+interval '6 hours'
        AND coalesce(es.actual_end_at,coalesce(es.actual_start_at,es.scheduled_start_at)+interval '6 hours')
          >=coalesce(h.actual_start_at,h.scheduled_start_at)-interval '30 minutes'
        AND coalesce(es.actual_start_at,es.scheduled_start_at)<=coalesce(h.actual_end_at,coalesce(h.actual_start_at,h.scheduled_start_at)+interval '6 hours')+interval '30 minutes'
        AND (e.id=ANY(${suspects}::uuid[]) OR pn.external_streamer_id IS NOT NULL OR public.reverse_collaborator_mentions(es.title,h.aliases)
          OR public.reverse_collaborator_mentions(es.description,h.aliases))
      ORDER BY es.last_polled_at DESC,es.id LIMIT 11
    ), requested AS (
      SELECT jsonb_build_object('id',e.id,'name',left(coalesce(e.display_name,e.raw_name),64),
        'youtube',CASE WHEN e.platform='youtube' THEN left(e.platform_channel_id,64) WHEN e.secondary_platform='youtube' THEN left(e.secondary_channel_id,64) END,
        'peer',coalesce(pn.evidence,'[]'::jsonb)) AS item
      FROM public.external_streamer e LEFT JOIN peer_names pn ON pn.external_streamer_id=e.id
      WHERE e.review_status='approved' AND (e.id=ANY(${suspects}::uuid[]) OR pn.external_streamer_id IS NOT NULL)
        AND (${peerId}::uuid IS NULL OR e.id=ANY(${suspects}::uuid[]))
        AND NOT EXISTS(SELECT 1 FROM public.stream_collaborator rejected WHERE rejected.stream_id=${id}
          AND rejected.external_streamer_id=e.id AND rejected.review_status='rejected')
      ORDER BY (e.id=ANY(${suspects}::uuid[])) DESC,e.id LIMIT 2
    ), payload AS (
      SELECT jsonb_build_object('host',jsonb_build_object('id',h.id,'videoId',left(h.platform_video_id,64),'title',left(h.title,256),
        'revision',md5(jsonb_build_array(h.title,h.description,h.thumbnail_url,h.status,h.scheduled_start_at,h.actual_start_at,h.actual_end_at)::text),
        'aliases',to_jsonb(h.aliases),
        'start',coalesce(h.actual_start_at,h.scheduled_start_at),'end',h.actual_end_at,'status',h.status,
        'startKind',CASE WHEN h.actual_start_at IS NOT NULL THEN 'actual' ELSE 'scheduled' END,'observedAt',h.updated_at),
        'candidates',coalesce((SELECT jsonb_agg(item) FROM recent),'[]'::jsonb),
        'suspects',coalesce((SELECT jsonb_agg(item) FROM requested),'[]'::jsonb),
        'truncated',(SELECT count(*)>=11 FROM recent) OR (SELECT count(*)>=7 FROM peers),'observedAt',now()) AS value FROM host h
    ) SELECT CASE WHEN ${peerId}::uuid IS NOT NULL THEN
      CASE WHEN octet_length(value::text)<=4096 THEN value ELSE NULL END
      WHEN octet_length(value::text)<=24000 THEN value
      ELSE jsonb_set(jsonb_set(value,'{candidates}','[]'),'{truncated}','true') END AS value FROM payload`;
    return row?.value??null;
  });
}

export async function readIdentities(sql:postgres.Sql,channels:string[],hostId:string):Promise<Identity[]> {
  if (!channels.length) return [];
  const [row]=await sql`WITH matched AS (SELECT id,left(coalesce(display_name,raw_name),32) AS name,
    CASE WHEN platform='youtube' THEN left(platform_channel_id,64) ELSE left(secondary_channel_id,64) END AS youtube
    FROM public.external_streamer e WHERE review_status='approved'
      AND NOT EXISTS(SELECT 1 FROM public.stream_collaborator rejected WHERE rejected.stream_id=${hostId}
        AND rejected.external_streamer_id=e.id AND rejected.review_status='rejected') AND
      ((platform='youtube' AND platform_channel_id=ANY(${channels.slice(0,50)}::text[]))
       OR (secondary_platform='youtube' AND secondary_channel_id=ANY(${channels.slice(0,50)}::text[])))
  ), bounded AS (SELECT * FROM matched WHERE youtube IN (
      SELECT youtube FROM matched GROUP BY youtube HAVING count(*)=1) ORDER BY id LIMIT 50),
  payload AS (SELECT coalesce(jsonb_agg(to_jsonb(bounded)),'[]'::jsonb) AS value FROM bounded)
  SELECT CASE WHEN octet_length(value::text)<=10000 THEN value ELSE '[]'::jsonb END AS value FROM payload`;
  return row?.value??[];
}

/** One fixed key; provider attempts are precharged through the daemon's existing
 * backend connection. The reviewer role receives no quota-ledger write grant. */
export function createProductionDiscovery(reader:postgres.Sql) {
  const key=(process.env.YOUTUBE_API_KEYS??'').split(',')[0]?.trim();
  const enabled=process.env.REVERSE_COLLAB_YOUTUBE_ENABLED==='1'&&!!key;
  const service=createDiscoveryService({read:(id,suspects)=>readDiscovery(reader,id,suspects),
    identities:(channels,hostId)=>readIdentities(reader,channels,hostId),
    reserve:async(kind)=>{
      // The reservation functions accept project limits up to 60,000 units.
      const limit = Math.min(60_000, resolveYouTubeDailyQuotaLimit(process.env.YOUTUBE_DAILY_QUOTA_LIMIT));
      if (kind==='lookup') {
        const [r]=await reader`SELECT public.reserve_reverse_collaborator('lookup','',${limit}) AS allowed`;
        return r?.allowed===true;
      }
      const started=admissionStartedAt();
      const rows=await executeYouTubeCommit(db,statement`SELECT public.reserve_reverse_collaborator_v2(
        ${kind},${key!.slice(-6)},${limit}) AS permit`,3000);
      return rows[0]?.permit ? new YouTubeDispatchAuthorization(rows[0].permit as YouTubeAdmissionReceipt,started) : false;
    },
    ...(enabled?{request:async(endpoint:string,params:Record<string,string>,signal:AbortSignal,
      authorization?: boolean | YouTubeDispatchAuthorization)=>{
      if (!(authorization instanceof YouTubeDispatchAuthorization)) throw Error('provider admission missing');
      const client=new YouTubeClient({apiKeys:[key!],requireAdmission:true,requestTimeoutMs:6000,maxResponseBytes:1024*1024});
      const url=client.buildUrl('/'+endpoint,params);
      const op=endpoint==='search'?'search.list':endpoint==='channels'?'channels.list':endpoint==='playlistItems'?'playlistItems.list':'videos.list';
      return client.callJson(url,op,signal,authorization);
    }}:{}),
  });
  return service;
}

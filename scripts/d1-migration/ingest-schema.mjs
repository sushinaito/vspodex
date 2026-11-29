/** Explicit native SQL port of ingest.ts and youtube_snapshot_state_v2.
 * Only the local/full migration schema installer imports this artifact.
 */
export const ingestSourceFingerprints={
  reconcile_scheduled_streams:'418378125afcf90fc191f2d4d8a081b5',
  lock_channel_snapshot:'6577d9597e29e67fa7b5c65b69a54eac',
  youtube_snapshot_state_v2:'8d0756e6390e40f24680e832d002f439',
};
export const INGEST_CLOCK_SQL="(strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z')";
const now='NEW.created_at';
const time=(value,modifier)=>`(strftime('%Y-%m-%dT%H:%M:%f',${value},'${modifier}') || '000Z')`;
const oldMillis=c=>`(substr(${c},1,23)||'000Z')`;
const req=k=>`json_extract(NEW.input,'$.${k}')`;
const field=(alias,k)=>`json_extract(${alias}.value,'$.${k}')`;
const uuid="(lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-8'||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6))))";
const active=`(${req('platform')}='youtube' AND (SELECT mode FROM public__youtube_status_control WHERE id=1)<>'legacy')`;
const normalized=`WITH raw AS (
  SELECT cast(i.key AS INTEGER) AS ordinal,i.value AS item,s.id AS previous_id,
    coalesce(s.id,${uuid}) AS id,s.status AS old_status,s.is_hidden AS old_hidden,
    s.hidden_reason AS old_reason,coalesce(s.youtube_evidence,0) AS old_evidence,
    s.actual_start_at AS old_start,s.actual_end_at AS old_end,s.has_archive AS old_archive,
    s.concurrent_viewers AS old_viewers,${active} AS active,
    ${field('i','evidence')} AS incoming_evidence,
    (s.title IS NOT ${field('i','title')} OR ${oldMillis('s.scheduled_start_at')} IS NOT ${field('i','scheduledStartAt')}
      OR (${field('i','gameNameRaw')} IS NOT NULL AND s.game_name_raw IS NOT ${field('i','gameNameRaw')})) AS visible_diff
  FROM json_each(NEW.input,'$.streams') i LEFT JOIN public__stream s
    ON s.platform=${req('platform')} AND s.platform_video_id=${field('i','platformVideoId')}
), compared AS (
  SELECT *,coalesce(active AND previous_id IS NOT NULL AND (incoming_evidence=0 OR old_evidence>incoming_evidence
    OR (old_evidence=incoming_evidence AND (${oldMillis('old_start')} IS NOT json_extract(item,'$.actualStartAt')
      OR ${oldMillis('old_end')} IS NOT json_extract(item,'$.actualEndAt')))),0) AS retained,
    coalesce(NOT active AND ${req('platform')}='youtube' AND old_status='ended' AND old_end IS NOT NULL
      AND json_extract(item,'$.status')='live' AND json_extract(item,'$.actualEndAt') IS NULL
      AND json_extract(item,'$.concurrentViewers') IS NULL,0) AS rejected
  FROM raw
), effective AS (
  SELECT *,CASE WHEN active THEN max(old_evidence,incoming_evidence) ELSE old_evidence END AS evidence,
    CASE WHEN active AND retained THEN old_status WHEN active AND incoming_evidence=2 THEN 'ended'
      WHEN active AND incoming_evidence=1 THEN 'live' WHEN active THEN coalesce(old_status,'scheduled')
      WHEN rejected THEN 'ended' ELSE json_extract(item,'$.status') END AS status,
    CASE WHEN active AND retained THEN old_start WHEN active AND incoming_evidence=0 THEN NULL ELSE json_extract(item,'$.actualStartAt') END AS actual_start,
    CASE WHEN (active AND retained) OR rejected THEN old_end WHEN active AND incoming_evidence<2 THEN NULL ELSE json_extract(item,'$.actualEndAt') END AS actual_end,
    CASE WHEN active AND retained THEN old_archive OR json_extract(item,'$.hasArchive') ELSE json_extract(item,'$.hasArchive') END AS archive,
    CASE WHEN rejected THEN old_viewers ELSE json_extract(item,'$.concurrentViewers') END AS viewers
  FROM compared
), visibility AS (
  SELECT *,coalesce(CASE WHEN active THEN old_reason IN ('youtube_no_show','upstream_gone') AND (
      (evidence>0 AND status='live') OR (evidence=2 AND actual_start IS NOT NULL AND archive)
      OR (old_reason='youtube_no_show' AND status='scheduled' AND json_extract(item,'$.scheduledStartAt')>${now}))
    ELSE NOT rejected AND ((status='live' AND old_status IS NOT 'live') OR (old_reason='youtube_no_show' AND (
      (status='scheduled' AND json_extract(item,'$.scheduledStartAt')>${now}) OR (status='ended' AND actual_start IS NOT NULL AND archive)))) END,0) AS unhide
  FROM effective
)
SELECT coalesce(json_group_array(json_object('i',ordinal,'id',id,'oldStatus',old_status,
  'oldReason',old_reason,'oldHidden',coalesce(old_hidden,0),'active',coalesce(active,0),
  'rejected',rejected,'visibleDiff',visible_diff,'status',status,'evidence',evidence,
  'start',CASE WHEN active AND previous_id IS NOT NULL AND evidence<=old_evidence THEN old_start ELSE actual_start END,
  'end',CASE WHEN active AND previous_id IS NOT NULL AND evidence<=old_evidence THEN old_end ELSE actual_end END,
  'archive',archive,'viewers',viewers,'hidden',CASE WHEN unhide THEN 0 ELSE coalesce(old_hidden,0) END,
  'reason',CASE WHEN unhide THEN NULL ELSE old_reason END)), '[]') FROM visibility`;
// Direct ordinal lookup avoids re-scanning the full input array for every row.
const inputField=k=>`json_extract(NEW.input,'$.streams['||${field('r','i')}||'].${k}')`;
const rows="json_each((SELECT state FROM app_ingest_operation WHERE id=NEW.id),'$.rows')";
const orphans="json_each((SELECT state FROM app_ingest_operation WHERE id=NEW.id),'$.orphans')";
const changed=`(${field('r','oldStatus')} IS NOT ${field('r','status')})`;
const tallyRescue=`(NOT ${field('r','rejected')} AND ${field('r','oldReason')}='youtube_no_show' AND (
  (${field('r','status')}='live' AND ${field('r','oldStatus')}<>'live') OR
  (${field('r','status')}='scheduled' AND ${inputField('scheduledStartAt')}>${now}) OR
  (${field('r','status')}='ended' AND ${field('r','start')} IS NOT NULL AND ${field('r','archive')})))`;
const assignments=['title','description','status','youtube_evidence','scheduled_start_at','actual_start_at','actual_end_at','thumbnail_url','concurrent_viewers','has_archive','game_name_raw','topic_slug','is_hidden','hidden_reason'];
const set=assignments.map(c=>`${c}=${c==='game_name_raw'?`coalesce(excluded.${c},public__stream.${c})`:`excluded.${c}`}`);
const differs=assignments.map(c=>`public__stream.${c} IS NOT ${c==='game_name_raw'?`coalesce(excluded.${c},public__stream.${c})`:`excluded.${c}`}`).join(' OR ');

export const ingestSchemaStatements=[
 {id:'app-ingest-operation',sql:`CREATE TABLE app_ingest_operation (
   id TEXT PRIMARY KEY NOT NULL, request_hash TEXT NOT NULL CHECK(length(request_hash)=64 AND request_hash NOT GLOB '*[^0-9a-f]*'),
   created_at TEXT NOT NULL DEFAULT ${INGEST_CLOCK_SQL}, expires_at TEXT NOT NULL, input TEXT, state TEXT, result TEXT, poll TEXT, websub TEXT,
   CHECK(poll IS NULL OR websub IS NULL),
   CHECK(websub IS NULL OR (json_valid(websub) AND length(CAST(websub AS BLOB))<=8192)),
   CHECK(poll IS NULL OR (json_valid(poll) AND length(CAST(poll AS BLOB))<=8192)),
   CHECK(input IS NULL OR (json_valid(input) AND length(CAST(input AS BLOB))<=1048576)),
   CHECK(state IS NULL OR json_valid(state)), CHECK(result IS NULL OR (json_valid(result) AND length(result)<=1024)),
   CHECK(coalesce(length(CAST(input AS BLOB)),0)+coalesce(length(CAST(state AS BLOB)),0)<=1900000)
 ) STRICT`},
 {id:'app-ingest-operation-age',sql:'CREATE INDEX app_ingest_operation_age ON app_ingest_operation(expires_at)'},
 {id:'app-ingest-operation-admission',sql:`CREATE TRIGGER app_ingest_operation_admission BEFORE INSERT ON app_ingest_operation WHEN NEW.input IS NOT NULL BEGIN
   SELECT CASE WHEN json_type(NEW.input,'$.streams')<>'array' OR json_array_length(NEW.input,'$.streams')>1000
     THEN RAISE(ABORT,'invalid snapshot input') END;
   SELECT CASE WHEN NEW.expires_at IS NOT ${time(req('issuedAt'),'+10 minutes')} OR NEW.expires_at<=${now} OR ${req('issuedAt')}>${time(now,'+5 seconds')}
     THEN RAISE(ABORT,'expired snapshot operation') END;
   SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM app_ingest_operation WHERE id=NEW.id)
     AND (SELECT count(*) FROM app_ingest_operation)>=4096 THEN RAISE(ABORT,'snapshot receipt capacity') END;
   SELECT CASE WHEN ${req('platform')}='youtube' AND (NEW.poll IS NULL OR json_extract(NEW.poll,'$.outcome')='success')
     AND NOT EXISTS(SELECT 1 FROM public__youtube_status_control WHERE id=1)
     THEN RAISE(ABORT,'missing YouTube lifecycle control') END;
   SELECT CASE WHEN json(NEW.poll) IS NOT json(json_extract(NEW.input,'$.poll'))
     OR (NEW.poll IS NOT NULL AND (json_extract(NEW.poll,'$.outcome') NOT IN ('success','adapter_failed','quota_deferred','write_failed')
       OR json_extract(NEW.poll,'$.channel_id') IS NOT ${req('channelId')} OR json_extract(NEW.poll,'$.platform') IS NOT ${req('platform')}
       OR (json_type(NEW.poll,'$.retry_early') IS NOT NULL AND (json_type(NEW.poll,'$.retry_early')<>'true'
         OR json_extract(NEW.poll,'$.outcome') NOT IN ('adapter_failed','quota_deferred')))))
     THEN RAISE(ABORT,'invalid poll envelope') END;
   SELECT CASE WHEN json(NEW.websub) IS NOT json(json_extract(NEW.input,'$.websub'))
     OR (NEW.websub IS NOT NULL AND (json_extract(NEW.websub,'$.channel_id') IS NOT ${req('channelId')}
       OR json_extract(NEW.websub,'$.platform') IS NOT ${req('platform')})) THEN RAISE(ABORT,'invalid WebSub envelope') END;
 END`},
 {id:'app-ingest-operation-apply',sql:`CREATE TRIGGER app_ingest_operation_apply AFTER INSERT ON app_ingest_operation WHEN NEW.input IS NOT NULL
   AND (NEW.poll IS NULL OR json_extract(NEW.poll,'$.outcome')='success') BEGIN
   UPDATE app_ingest_operation SET state=json_object('rows',json((${normalized})),'orphans',json((
     SELECT coalesce(json_group_array(s.id),'[]') FROM public__stream s
     WHERE s.channel_id=${req('channelId')} AND s.platform=${req('platform')} AND s.status='live'
       AND NOT ${req('skipOrphanReconciliation')} AND NOT coalesce(${active},0)
       AND NOT EXISTS(SELECT 1 FROM json_each(NEW.input,'$.streams') i WHERE ${field('i','platformVideoId')}=s.platform_video_id)
   ))) WHERE id=NEW.id;
   SELECT CASE WHEN json_array_length((SELECT state FROM app_ingest_operation WHERE id=NEW.id),'$.orphans')>1000 THEN RAISE(ABORT,'snapshot orphan bound') END;
   UPDATE public__channel SET description=${req('channelMeta.description')},updated_at=${now}
     WHERE id=${req('channelId')} AND primary_platform=${req('platform')}
       AND ${req('channelMeta.description')} IS NOT NULL AND description IS NOT ${req('channelMeta.description')};
   UPDATE public__channel SET avatar_url=coalesce(${req('channelMeta.avatarUrl')},avatar_url),
       banner_url=coalesce(${req('channelMeta.bannerUrl')},banner_url),media_refreshed_at=${now},updated_at=${now}
     WHERE id=${req('channelId')} AND (${req('channelMeta.avatarUrl')} IS NOT NULL OR ${req('channelMeta.bannerUrl')} IS NOT NULL)
       AND (media_refreshed_at IS NULL OR media_refreshed_at<(strftime('%Y-%m-%dT%H:%M:%f',${now},'+9 hours','start of day','-9 hours')||'000Z'));
   INSERT INTO public__stream(id,channel_id,platform,platform_video_id,title,title_observed_at,title_observed_hash,description,status,youtube_evidence,
      scheduled_start_at,actual_start_at,actual_end_at,thumbnail_url,concurrent_viewers,is_members_only,has_archive,game_name_raw,topic_slug,is_hidden,hidden_reason,created_at,updated_at)
     SELECT ${field('r','id')},${req('channelId')},${req('platform')},${inputField('platformVideoId')},${inputField('title')},${req('issuedAt')},${inputField('titleObservedHash')},${inputField('description')},
       ${field('r','status')},${field('r','evidence')},${inputField('scheduledStartAt')},${field('r','start')},${field('r','end')},${inputField('thumbnailUrl')},
       ${field('r','viewers')},${inputField('isMembersOnly')},${field('r','archive')},${inputField('gameNameRaw')},${inputField('topicSlug')},${field('r','hidden')},${field('r','reason')},${now},${now}
     FROM ${rows} r
     WHERE true ON CONFLICT(platform,platform_video_id) DO UPDATE SET ${set.join(',')},title_observed_at=excluded.title_observed_at,title_observed_hash=excluded.title_observed_hash,updated_at=excluded.updated_at WHERE ${differs};
   INSERT INTO public__stream_viewer_snapshot(stream_id,sampled_at,viewers)
     SELECT id,CASE WHEN last_at>=${now} THEN
       CASE WHEN substr(last_at,21,6)='999999' THEN strftime('%Y-%m-%dT%H:%M:%S',substr(last_at,1,19)||'Z','+1 second')||'.000000Z'
         ELSE substr(last_at,1,20)||printf('%06d',CAST(substr(last_at,21,6) AS INTEGER)+1)||'Z' END
       ELSE ${now} END,viewers FROM (
         SELECT ${field('r','id')} AS id,${field('r','viewers')} AS viewers,
           (SELECT sampled_at FROM public__stream_viewer_snapshot WHERE stream_id=${field('r','id')} ORDER BY sampled_at DESC LIMIT 1) AS last_at
         FROM ${rows} r WHERE ${field('r','status')}='live' AND ${field('r','viewers')} IS NOT NULL
       ) WHERE true ON CONFLICT DO NOTHING;
   INSERT INTO public__stream_status_history(stream_id,from_status,to_status,transitioned_at)
     SELECT ${field('r','id')},${field('r','oldStatus')},${field('r','status')},${now} FROM ${rows} r WHERE ${changed};
   INSERT INTO public__notification_outbox(stream_id,kind,created_at)
     SELECT ${field('r','id')},${field('r','status')},${now} FROM ${rows} r
     WHERE ${changed} AND NOT (${field('r','active')} AND ${field('r','oldHidden')} AND coalesce(${field('r','oldReason')},'') NOT IN ('youtube_no_show','upstream_gone'))
       AND ((${field('r','status')}='live' AND ${field('r','start')}<=${now} AND ${field('r','start')}>=${time(now,'-30 minutes')})
         OR (${field('r','status')}='scheduled' AND ${field('r','oldStatus')} IS NULL AND ${inputField('scheduledStartAt')}>${now})) ON CONFLICT DO NOTHING;
   UPDATE public__stream SET status='ended',actual_end_at=${now},updated_at=${now} WHERE id IN (SELECT value FROM ${orphans});
   INSERT INTO public__stream_status_history(stream_id,from_status,to_status,transitioned_at)
     SELECT value,'live','ended',${now} FROM ${orphans};
   UPDATE app_ingest_operation SET result=json_object(
     'liveCount',(SELECT count(*) FROM ${rows} r WHERE ${field('r','status')}='live'),
     'scheduledCount',(SELECT count(*) FROM ${rows} r WHERE ${field('r','status')}='scheduled'),
     'imminentScheduledCount',(SELECT count(*) FROM ${rows} r
       WHERE ${field('r','status')}='scheduled' AND ${inputField('scheduledStartAt')} BETWEEN ${time(now,'-90 minutes')} AND ${time(now,'+5 minutes')}),
     'inserted',(SELECT count(*) FROM ${rows} r WHERE ${field('r','oldStatus')} IS NULL),
     'updated',(SELECT count(*) FROM ${rows} r WHERE ${field('r','oldStatus')} IS NOT NULL)+json_array_length(state,'$.orphans'),
     'transitions',(SELECT count(*) FROM ${rows} r WHERE ${changed})+json_array_length(state,'$.orphans'),
     'visibleChanges',(SELECT count(*) FROM ${rows} r
       WHERE ${changed} OR ${field('r','visibleDiff')} OR ${tallyRescue})+json_array_length(state,'$.orphans')
   ),input=NULL,state=NULL WHERE id=NEW.id;
 END`},
 {id:'app-ingest-poll-failure',sql:`CREATE TRIGGER app_ingest_poll_failure AFTER INSERT ON app_ingest_operation
   WHEN NEW.input IS NOT NULL AND NEW.poll IS NOT NULL AND json_extract(NEW.poll,'$.outcome')<>'success' BEGIN
   UPDATE app_ingest_operation SET result=json_object('outcome',json_extract(NEW.poll,'$.outcome')),input=NULL,state=NULL WHERE id=NEW.id;
 END`},
 {id:'app-ingest-poll-finish',sql:`CREATE TRIGGER app_ingest_poll_finish BEFORE UPDATE OF poll ON app_ingest_operation
   WHEN OLD.poll IS NOT NULL AND NEW.poll IS NULL BEGIN
   SELECT CASE WHEN OLD.input IS NOT NULL OR OLD.state IS NOT NULL OR OLD.result IS NULL
     THEN RAISE(ABORT,'unfinished poll snapshot') END;
   SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM public__channel_platform_link l JOIN public__channel c ON c.id=l.channel_id
     WHERE l.id=json_extract(OLD.poll,'$.link_id') AND l.channel_id=json_extract(OLD.poll,'$.channel_id')
       AND l.platform=json_extract(OLD.poll,'$.platform') AND l.platform_channel_id=json_extract(OLD.poll,'$.platform_channel_id')
       AND c.is_active=1 AND c.review_status='approved' AND l.poll_lease_owner=json_extract(OLD.poll,'$.owner')
       AND l.poll_lease_expires_at>${INGEST_CLOCK_SQL})
     THEN RAISE(ABORT,'poll ownership expired or changed before commit') END;
   UPDATE public__channel_platform_link SET
     last_polled_at=CASE WHEN json_type(OLD.poll,'$.retry_early')='true' THEN last_polled_at ELSE ${INGEST_CLOCK_SQL} END,
     last_successful_poll_at=CASE WHEN json_extract(OLD.poll,'$.outcome')='success' THEN ${INGEST_CLOCK_SQL} ELSE last_successful_poll_at END,
     poll_interval_seconds=CASE WHEN json_extract(OLD.poll,'$.outcome')<>'success' THEN poll_interval_seconds
       WHEN json_extract(OLD.result,'$.liveCount')>0 OR json_extract(OLD.result,'$.imminentScheduledCount')>0 THEN 30
       WHEN json_extract(OLD.result,'$.scheduledCount')>0 THEN 120 ELSE 300 END,
     poll_lease_owner=NULL,poll_lease_expires_at=NULL WHERE id=json_extract(OLD.poll,'$.link_id');
 END`},
 {id:'app-ingest-websub-finish',sql:`CREATE TRIGGER app_ingest_websub_finish BEFORE UPDATE OF websub ON app_ingest_operation
   WHEN OLD.websub IS NOT NULL AND NEW.websub IS NULL BEGIN
   SELECT CASE WHEN OLD.input IS NOT NULL OR OLD.state IS NOT NULL OR OLD.result IS NULL
     THEN RAISE(ABORT,'unfinished WebSub snapshot') END;
   SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM public__channel_platform_link
     WHERE id=json_extract(OLD.websub,'$.link_id') AND channel_id=json_extract(OLD.websub,'$.channel_id')
       AND platform=json_extract(OLD.websub,'$.platform') AND platform_channel_id=json_extract(OLD.websub,'$.platform_channel_id'))
     THEN RAISE(ABORT,'WebSub channel identity changed before commit') END;
   UPDATE public__channel_platform_link SET last_polled_at=${INGEST_CLOCK_SQL},last_successful_poll_at=${INGEST_CLOCK_SQL},
     poll_interval_seconds=CASE WHEN json_extract(OLD.result,'$.liveCount')>0 OR json_extract(OLD.result,'$.imminentScheduledCount')>0 THEN 30
       WHEN json_extract(OLD.result,'$.scheduledCount')>0 THEN 120 ELSE 300 END
     WHERE id=json_extract(OLD.websub,'$.link_id');
 END`}
];

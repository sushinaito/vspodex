import {INGEST_CLOCK_SQL as clock} from './ingest-schema.mjs';
import {YOUTUBE_CLOCK_MS} from './youtube-admission-schema.mjs';
import {liveShift as shift} from './external-live-observation-schema.mjs';
const cmd='app_external_history',broadcast='public__external_stream';
const req=k=>`(SELECT json_extract(request,'$.${k}') FROM ${cmd} WHERE id=1)`;
const active='EXISTS(SELECT 1 FROM public__external_live_control WHERE enabled=1)';
const channel="CASE WHEN x.platform='youtube' THEN x.platform_channel_id ELSE x.secondary_channel_id END";
const claim=`(SELECT coalesce(json_group_array(json_object('id',id,'platform_video_id',platform_video_id,'channel_id',channel_id,'lease',${clock})),'[]') FROM(
 SELECT b.id,b.platform_video_id,${channel} AS channel_id FROM ${broadcast} b JOIN public__external_streamer x ON x.id=b.external_streamer_id
 WHERE b.platform='youtube' AND b.status IN('live','scheduled') AND b.expires_at>${clock} AND x.review_status='approved'
 AND length(b.platform_video_id)=11 AND b.platform_video_id NOT GLOB '*[^A-Za-z0-9_-]*'
 AND(b.watch_status_checked_at IS NULL OR b.watch_status_checked_at<=${shift(clock,'-20 minutes')}) AND ${active}
 AND EXISTS(SELECT 1 FROM public__stream h JOIN public__channel c ON c.id=h.channel_id
 JOIN public__stream_collaborator sc ON sc.stream_id=h.id AND sc.external_streamer_id=x.id
 WHERE h.status='ended' AND h.actual_end_at>${shift(clock,'-2 hours')} AND h.actual_end_at<=${clock} AND h.is_hidden=0 AND c.is_active=1 AND c.review_status='approved' AND sc.review_status<>'rejected'
 AND(sc.external_youtube_stream_id=b.id OR b.detected_via_stream_id=h.id))
 ORDER BY b.watch_status_checked_at ASC NULLS FIRST,b.id LIMIT 24))`;
export const externalHistorySchemaStatements=[
 {id:'external-history-command',sql:`CREATE TABLE ${cmd}(id INTEGER PRIMARY KEY CHECK(id=1),request_id TEXT NOT NULL,request TEXT NOT NULL CHECK(json_valid(request) AND length(CAST(request AS BLOB))<=4096),wire TEXT CHECK(wire IS NULL OR(json_valid(wire) AND length(CAST(wire AS BLOB))<=65536)),started_ms INTEGER,final_ms INTEGER) STRICT`},
 {id:'external-history-apply',sql:`CREATE TRIGGER app_external_history_apply AFTER INSERT ON ${cmd} BEGIN
 UPDATE ${cmd} SET started_ms=${YOUTUBE_CLOCK_MS},wire=CASE WHEN ${req('kind')}='claim' THEN ${claim} ELSE 'true' END WHERE id=NEW.id;
 UPDATE ${broadcast} SET watch_status_checked_at=${clock} WHERE ${req('kind')}='claim' AND id IN(SELECT json_extract(value,'$.id') FROM ${cmd},json_each(wire));
 UPDATE ${broadcast} SET status=${req('status')},actual_start_at=${req('start')},actual_end_at=${req('end')},last_polled_at=${clock},updated_at=${clock}
 WHERE ${req('kind')}='finish' AND id=${req('id')} AND watch_status_checked_at=${req('lease')} AND status IN('live','scheduled') AND expires_at>${clock} AND ${active}
 AND EXISTS(SELECT 1 FROM public__external_streamer x WHERE x.id=${broadcast}.external_streamer_id AND x.review_status='approved' AND ${channel}=${req('channel')});END`},
 {id:'external-history-finish',sql:`CREATE TRIGGER app_external_history_finish AFTER UPDATE OF final_ms ON ${cmd} BEGIN
 SELECT CASE WHEN NEW.final_ms IS NULL OR NEW.final_ms<NEW.started_ms OR NEW.final_ms>=NEW.started_ms+1000 THEN RAISE(ABORT,'expired history command') END;DELETE FROM ${cmd} WHERE id=NEW.id;END`},
];

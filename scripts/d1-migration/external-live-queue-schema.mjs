import {liveInstant,liveShift as shift,liveStartWindow,liveNextAttempt,liveAfterAttempt} from './external-live-observation-schema.mjs';
import {INGEST_CLOCK_SQL as clock} from './ingest-schema.mjs';
import {YOUTUBE_CLOCK_MS} from './youtube-admission-schema.mjs';
export const externalLiveQueueSourceFingerprints={
 external_live_start_window_until:'bd458fc880573a812a0a4fd45eec2ab7',
 reserve_external_twitch:'2eba0d707f28369dd7f4006211023372',
 external_live_accounts:'ebb73bae26199c7dbdc75efac82cc92a',
 request_external_live:'09fc622a42361a3a5371b049472264c5',
 request_external_live_event:'5512ba200340646852ee87c2944b29c6',
 external_live_signal:'93b7f2c58e877c2df1c8a6345febbfe2',
};
const command='app_external_live_command',queue='public__external_streamer_live_state';
const req=key=>`(SELECT json_extract(request,'$.${key}') FROM ${command} WHERE id=1)`;
const active='EXISTS(SELECT 1 FROM public__external_live_control WHERE enabled=1)';
const same='account_key=excluded.account_key';
// The shared native archive trigger normalizes request updates before their
// original byte/record bound, including microsecond expiry and source order.
const eventUpdate=`account_key=excluded.account_key,
 current_stream_id=CASE WHEN ${same} THEN current_stream_id END,
 broadcast_id=CASE WHEN ${same} THEN broadcast_id END,
 archive_pending=CASE WHEN ${same} THEN archive_pending ELSE 0 END,
 pending_archives=CASE WHEN ${same} THEN pending_archives ELSE '[]' END,
 state=CASE WHEN ${same} THEN state ELSE 'checking' END,
 checked_at=CASE WHEN ${same} THEN checked_at END,
 last_attempt_at=CASE WHEN ${same} THEN last_attempt_at END,
 lease_token=CASE WHEN ${same} THEN lease_token END,
 lease_until=CASE WHEN ${same} THEN lease_until END,
 revision=CASE WHEN ${same} THEN revision WHEN CAST(revision AS INTEGER)<9223372036854775807 THEN CAST(CAST(revision AS INTEGER)+1 AS TEXT) ELSE NULL END,
 event_until=excluded.event_until,wanted_until=max(wanted_until,excluded.wanted_until),
 next_check_at=CASE WHEN NOT (${same}) THEN ${clock} ELSE min(next_check_at,CASE WHEN failures>0 THEN ${liveAfterAttempt('last_attempt_at','+20 minutes')} WHEN ${liveNextAttempt()}<${liveStartWindow(queue+'.external_streamer_id')} THEN ${liveNextAttempt()} ELSE ${liveAfterAttempt('last_attempt_at','+2 minutes')} END) END`;
const eventInsert=predicate=>`INSERT INTO ${queue}(external_streamer_id,platform,account_key,wanted_until,event_until)
 SELECT a.external_streamer_id,a.platform,a.account_key,${shift(clock,'+1 hour')},${shift(clock,'+1 hour')} FROM app_external_live_accounts a
 WHERE ${active} AND (${predicate}) ON CONFLICT(external_streamer_id,platform) DO UPDATE SET ${eventUpdate};`;
/** request_external_live (0085): viewer demand on the twenty-minute floor.
 * Also the fall-through of a cup-start hint that was not granted. */
export const externalLiveViewerInsert=({when,person,platform})=>`INSERT INTO ${queue}(external_streamer_id,platform,account_key,wanted_until)
 SELECT a.external_streamer_id,a.platform,a.account_key,${shift(clock,'+20 minutes')} FROM app_external_live_accounts a
 WHERE ${active} AND ${when} AND a.external_streamer_id=${person} AND (${platform} IS NULL OR a.platform=${platform})
 ON CONFLICT(external_streamer_id,platform) DO UPDATE SET wanted_until=max(wanted_until,excluded.wanted_until),requested_at=${clock}
 WHERE account_key=excluded.account_key AND requested_at<=${shift(clock,'-20 minutes')}
 AND (checked_at IS NULL OR checked_at<=${shift(clock,'-20 minutes')}) AND(last_attempt_at IS NULL OR last_attempt_at<=${shift(clock,'-20 minutes')});`;
const viewerInsert=externalLiveViewerInsert({when:`${req('kind')}='viewer'`,person:req('person'),platform:req('platform')});
const liveHost=`EXISTS(SELECT 1 FROM public__stream_collaborator sc JOIN public__stream s ON s.id=sc.stream_id JOIN public__channel c ON c.id=s.channel_id
 WHERE sc.external_streamer_id=q.external_streamer_id AND sc.review_status<>'rejected' AND s.status='live' AND s.is_hidden=0 AND c.is_active=1 AND c.review_status='approved')`;
const archiveWork=`q.platform='twitch' AND EXISTS(SELECT 1 FROM json_each(q.pending_archives) w WHERE ${liveInstant("json_extract(w.value,'$.expiresAt')")}>${liveInstant(clock)})`;
const archiveEvent=`q.platform='twitch' AND EXISTS(SELECT 1 FROM json_each(q.pending_archives) w
 JOIN public__stream_collaborator sc ON sc.external_streamer_id=q.external_streamer_id AND sc.external_twitch_stream_id=lower(json_extract(w.value,'$.streamId'))
 JOIN public__stream h ON h.id=sc.stream_id JOIN public__channel c ON c.id=h.channel_id
 WHERE ${liveInstant("json_extract(w.value,'$.expiresAt')")}>${liveInstant(clock)} AND sc.review_status<>'rejected' AND h.is_hidden=0 AND c.is_active=1 AND c.review_status='approved')`;
const priority=`CASE WHEN coalesce(q.event_until>${clock} OR ${liveHost},0) THEN 0 WHEN (${archiveEvent}) THEN 1 WHEN q.wanted_until>${clock} THEN 2 ELSE 3 END`;
const uuid="(lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-8'||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6))))";
const claimWire=`(SELECT coalesce(json_group_array(json_object('external_streamer_id',external_streamer_id,'platform',platform,'account_key',account_key,
 'lease_token',lease_token,'revision',CAST(revision AS TEXT),'handle',handle,'current_stream_id',current_stream_id,'broadcast_id',broadcast_id,
 'archive_pending',json(CASE WHEN archive_pending THEN 'true' ELSE 'false' END),'has_pending_archives',json(CASE WHEN has_pending_archives THEN 'true' ELSE 'false' END),
 'viewer_only',json(CASE WHEN priority>=2 THEN 'true' ELSE 'false' END),'archive_only',json(CASE WHEN priority IN(1,3) THEN 'true' ELSE 'false' END),'video_id',video_id,'broadcast_status',broadcast_status)),'[]') FROM(SELECT * FROM(
 SELECT q.external_streamer_id,q.platform,q.account_key,${uuid} AS lease_token,q.revision,a.handle,q.current_stream_id,q.broadcast_id,q.archive_pending,
 EXISTS(SELECT 1 FROM json_each(q.pending_archives) w WHERE ${liveInstant("json_extract(w.value,'$.expiresAt')")}>${liveInstant(clock)}) AS has_pending_archives,
 ${priority} AS priority,b.platform_video_id AS video_id,b.status AS broadcast_status
 FROM ${queue} q JOIN app_external_live_accounts a ON a.external_streamer_id=q.external_streamer_id AND a.platform=q.platform AND a.account_key=q.account_key
 LEFT JOIN public__external_stream b ON b.id=q.current_stream_id
 WHERE ${active} AND q.platform=${req('platform')} AND q.next_check_at<=${clock} AND(q.lease_until IS NULL OR q.lease_until<${clock})
 AND(q.wanted_until>${clock} OR (${archiveWork}) OR ${liveHost})
 ORDER BY priority,q.next_check_at,q.external_streamer_id LIMIT CASE WHEN ${req('platform')}='twitch' THEN 25 ELSE 8 END) ORDER BY priority,external_streamer_id))`;
export const externalLiveQueueSchemaStatements=[
 {id:'external-live-accounts',sql:`CREATE VIEW app_external_live_accounts AS
 SELECT id AS external_streamer_id,platform,coalesce(nullif(platform_channel_id,''),nullif(platform_handle,'')) AS account_key,platform_handle AS handle
 FROM public__external_streamer WHERE review_status='approved' AND platform IN('youtube','twitch') AND coalesce(nullif(platform_channel_id,''),nullif(platform_handle,'')) IS NOT NULL
 UNION ALL SELECT id,secondary_platform,coalesce(nullif(secondary_channel_id,''),nullif(secondary_handle,'')),secondary_handle
 FROM public__external_streamer WHERE review_status='approved' AND secondary_platform IN('youtube','twitch') AND secondary_platform<>platform
 AND coalesce(nullif(secondary_channel_id,''),nullif(secondary_handle,'')) IS NOT NULL`},
 {id:'external-live-command',sql:`CREATE TABLE ${command}(id INTEGER PRIMARY KEY CHECK(id=1),request_id TEXT NOT NULL,request TEXT NOT NULL CHECK(json_valid(request) AND length(CAST(request AS BLOB))<=2048),wire TEXT CHECK(wire IS NULL OR(json_valid(wire) AND length(CAST(wire AS BLOB))<=65536)),started_ms INTEGER,final_ms INTEGER) STRICT`},
 {id:'external-live-command-apply',sql:`CREATE TRIGGER app_external_live_command_apply AFTER INSERT ON ${command} BEGIN
 UPDATE ${command} SET started_ms=${YOUTUBE_CLOCK_MS},wire='true' WHERE id=NEW.id;
 ${viewerInsert}
 ${eventInsert(`${req('kind')}='event' AND a.external_streamer_id=${req('person')} AND (${req('platform')} IS NULL OR a.platform=${req('platform')})`)}
 UPDATE ${command} SET wire=${claimWire} WHERE id=NEW.id AND ${req('kind')}='claim';
 UPDATE ${queue} SET lease_token=(SELECT json_extract(w.value,'$.lease_token') FROM ${command} cmd,json_each(cmd.wire) w WHERE json_extract(w.value,'$.external_streamer_id')=${queue}.external_streamer_id AND json_extract(w.value,'$.platform')=${queue}.platform),
 lease_until=${shift(clock,'+3 minutes')},last_attempt_at=${clock}
 WHERE (external_streamer_id,platform) IN(SELECT json_extract(w.value,'$.external_streamer_id'),json_extract(w.value,'$.platform') FROM ${command} cmd,json_each(cmd.wire) w WHERE ${req('kind')}='claim');
 END`},
 {id:'external-live-command-finish',sql:`CREATE TRIGGER app_external_live_command_finish AFTER UPDATE OF final_ms ON ${command} BEGIN
 SELECT CASE WHEN NEW.final_ms IS NULL OR NEW.final_ms<NEW.started_ms OR NEW.final_ms>=NEW.started_ms+1000 THEN RAISE(ABORT,'expired external live queue command') END;
 DELETE FROM ${command} WHERE id=NEW.id;END`},
];
for(const operation of ['INSERT','UPDATE OF external_streamer_id,review_status'])externalLiveQueueSchemaStatements.push({id:'external-live-collaborator-signal-'+operation,sql:`CREATE TRIGGER app_external_live_collaborator_${operation==='INSERT'?'insert':'update'} AFTER ${operation} ON public__stream_collaborator
 WHEN NEW.external_streamer_id IS NOT NULL AND NEW.review_status<>'rejected' AND EXISTS(SELECT 1 FROM public__stream s JOIN public__channel c ON c.id=s.channel_id WHERE s.id=NEW.stream_id AND s.is_hidden=0 AND s.status='live' AND c.is_active=1 AND c.review_status='approved') BEGIN
 ${eventInsert('a.external_streamer_id=NEW.external_streamer_id')} END`});
externalLiveQueueSchemaStatements.push(
 {id:'external-live-host-signal',sql:`CREATE TRIGGER app_external_live_host_signal AFTER UPDATE OF status,actual_start_at ON public__stream
 WHEN (OLD.status IS NOT NEW.status OR(NEW.status='live' AND OLD.actual_start_at IS NOT NEW.actual_start_at AND NEW.actual_start_at<=${clock} AND NEW.actual_start_at>${shift(clock,'-10 minutes')})) AND NEW.status IN('live','ended') AND NEW.is_hidden=0 AND EXISTS(SELECT 1 FROM public__channel WHERE id=NEW.channel_id AND is_active=1 AND review_status='approved') BEGIN
 ${eventInsert("a.external_streamer_id IN(SELECT DISTINCT external_streamer_id FROM public__stream_collaborator WHERE stream_id=NEW.id AND external_streamer_id IS NOT NULL AND review_status<>'rejected')")} END`},
 {id:'external-live-identity-signal',sql:`CREATE TRIGGER app_external_live_identity_signal AFTER UPDATE OF review_status,platform,platform_channel_id,platform_handle,secondary_platform,secondary_channel_id,secondary_handle ON public__external_streamer
 WHEN EXISTS(SELECT 1 FROM ${queue} WHERE external_streamer_id=NEW.id) OR EXISTS(SELECT 1 FROM public__stream_collaborator sc JOIN public__stream s ON s.id=sc.stream_id WHERE sc.external_streamer_id=NEW.id AND s.status='live' AND s.is_hidden=0) BEGIN
 ${eventInsert('a.external_streamer_id=NEW.id')} END`},
);

import {INGEST_CLOCK_SQL as clock} from './ingest-schema.mjs';
export const externalLiveObservationSourceFingerprints={
 external_live_observation:'9583f5e2d9629b6df1ec9ffd4aa57062',
 external_live_preserve_archive:'6f47cf6e4551bf13fbb1d4dd80589cdb',
};
export const liveShift=(value,interval)=>`(strftime('%Y-%m-%dT%H:%M:%S',substr(${value},1,19)||'Z','${interval}')||substr(${value},20,7)||'Z')`;
/** Same persisted original host window as migration0101; no viewer clock. */
export const liveStartWindow=owner=>`(SELECT max(${liveShift('h.actual_start_at','+10 minutes')}) FROM public__stream_collaborator sc JOIN public__stream h ON h.id=sc.stream_id JOIN public__channel c ON c.id=h.channel_id
 WHERE sc.external_streamer_id=${owner} AND sc.review_status<>'rejected' AND h.status='live' AND h.is_hidden=0 AND c.is_active=1 AND c.review_status='approved' AND h.actual_start_at<=${clock} AND h.actual_start_at>${liveShift(clock,'-10 minutes')})`;
/** GREATEST(now(),COALESCE(attempt,'-infinity')+interval): a NULL attempt is now(). A sum past 9999-12-31, where SQLite's
 * date functions stop and PostgreSQL's do not, is 'infinity' (after every stored instant: it lands in no window and
 * min() keeps the other side), never now(). */
export const liveAfterAttempt=(attempt,interval)=>`(CASE WHEN ${attempt} IS NULL THEN ${clock} WHEN ${liveShift(attempt,interval)} IS NOT NULL THEN max(${clock},${liveShift(attempt,interval)}) WHEN ${attempt}>${clock} THEN 'infinity' ELSE ${clock} END)`;
export const liveNextAttempt=(attempt='last_attempt_at')=>liveAfterAttempt(attempt,'+30 seconds');
/** Preserve PostgreSQL's microseconds; JS Date decisions deliberately request
 * three digits instead. Strip the fraction before SQLite parses the timezone
 * so its millisecond rounding cannot carry into the next second. */
export const liveInstant=(value,digits=6)=>`(WITH v(v) AS(SELECT ${value}),z(v,z) AS(SELECT v,CASE WHEN instr(substr(v,20),'+')>0 THEN substr(v,19+instr(substr(v,20),'+')) WHEN instr(substr(v,20),'-')>0 THEN substr(v,19+instr(substr(v,20),'-')) ELSE 'Z' END FROM v)
 SELECT CAST(strftime('%s',substr(v,1,19)||CASE WHEN length(z)=3 THEN z||':00' ELSE z END) AS INTEGER)*${10**digits}+CASE WHEN substr(v,20,1)='.' THEN CAST(substr(substr(v,21,length(v)-20-length(z))||'000000',1,${digits}) AS INTEGER) ELSE 0 END FROM z)`;
export const liveRevision=value=>`CASE WHEN ${value}<9223372036854775807 THEN ${value}+1 ELSE NULL END`;
export const liveActive='EXISTS(SELECT 1 FROM public__external_live_control WHERE enabled=1)';
const q='public__external_streamer_live_state';
// Count the original decimal token, never SQLite's rounded IEEE754 atom.
// jsonb retains decimal scale (including zero) and expands exponent notation.
const decimalBytes=token=>`(WITH token(t) AS(SELECT lower(${token})),parts(t,m,e) AS(SELECT t,CASE WHEN instr(t,'e')>0 THEN substr(t,1,instr(t,'e')-1) ELSE t END,CASE WHEN instr(t,'e')>0 THEN CAST(substr(t,instr(t,'e')+1) AS INTEGER) ELSE 0 END FROM token),unsigned(t,m,e) AS(SELECT t,ltrim(m,'-'),e FROM parts),digits(t,d,p,e) AS(SELECT t,replace(m,'.',''),CASE WHEN instr(m,'.')>0 THEN instr(m,'.')-1 ELSE length(m) END,e FROM unsigned)
 SELECT CASE WHEN substr(t,1,1)='-' AND ltrim(d,'0')<>'' THEN 1 ELSE 0 END+CASE WHEN ltrim(d,'0')='' THEN 1 ELSE max(1,p+e-(length(d)-length(ltrim(d,'0')))) END+CASE WHEN length(d)-p-e>0 THEN 1+length(d)-p-e ELSE 0 END FROM digits)`;
// jsonb separators contain spaces and strings are measured after decoding.
// Imported JSON remains source text; this expression does not coerce numbers.
export const archiveJsonBytes=value=>`(SELECT sum(CASE j.type WHEN 'object' THEN 2 WHEN 'array' THEN 2 WHEN 'text' THEN length(CAST(json_quote(j.atom) AS BLOB)) WHEN 'null' THEN 4 WHEN 'true' THEN 4 WHEN 'false' THEN 5 ELSE ${decimalBytes(`(${value} -> j.fullkey)`)} END
 +CASE WHEN j.parent IS NULL THEN 0 WHEN typeof(j.key)='text' THEN length(CAST(json_quote(j.key) AS BLOB))+2 ELSE 0 END
 +CASE WHEN j.type IN('object','array') THEN max(0,(SELECT count(*) FROM json_tree(${value}) child WHERE child.parent=j.id)-1)*2 ELSE 0 END) FROM json_tree(${value}) j)`;
const valid=value=>`json_type(${value})='array' AND json_array_length(${value})<=5 AND ${archiveJsonBytes(value)}<=1024`;
const guard='app_external_live_archive_guard';
const enabled=`NEW.platform='twitch' AND ${liveActive}`;
const changed=`NEW.current_stream_id IS NOT OLD.current_stream_id AND (SELECT actual_start_at FROM public__external_stream WHERE id=NEW.current_stream_id) IS NOT (SELECT actual_start_at FROM public__external_stream WHERE id=OLD.current_stream_id)`;
const expired=`NEW.current_stream_id IS OLD.current_stream_id AND EXISTS(SELECT 1 FROM json_each(OLD.pending_archives) w WHERE json_extract(w.value,'$.broadcastId')=OLD.broadcast_id AND ${liveInstant("json_extract(w.value,'$.expiresAt')")}<=${liveInstant(clock)})`;
const archivePending=`CASE WHEN ${expired} THEN 0 ELSE NEW.archive_pending END`;
const append=`OLD.archive_pending=1 AND (${archivePending})=1 AND OLD.current_stream_id IS NOT NULL AND OLD.broadcast_id<>'' AND OLD.broadcast_id NOT GLOB '*[^0-9]*'
 AND ((${changed}) OR (OLD.state='live' AND NEW.state='offline')) AND NOT EXISTS(SELECT 1 FROM json_each(NEW.pending_archives) w WHERE json_extract(w.value,'$.broadcastId')=OLD.broadcast_id)`;
const work=`CASE WHEN ${append} THEN json_insert(NEW.pending_archives,'$[#]',json_object('streamId',OLD.current_stream_id,'broadcastId',OLD.broadcast_id,'expiresAt',${liveShift(clock,'+36 hours')})) ELSE NEW.pending_archives END`;
const pending=`(SELECT coalesce(json_group_array(json(value)),'[]') FROM(SELECT value FROM(SELECT value,key FROM json_each(${work}) WHERE ${liveInstant("json_extract(value,'$.expiresAt')")}>${liveInstant(clock)} ORDER BY CAST(key AS INTEGER) DESC LIMIT 5) ORDER BY CAST(key AS INTEGER)))`;
const finalPending=`CASE WHEN NEW.account_key<>OLD.account_key THEN '[]' WHEN ${enabled} THEN ${pending} ELSE NEW.pending_archives END`;
const finalFlag=`CASE WHEN NEW.account_key=OLD.account_key AND ${enabled} THEN ${archivePending} ELSE NEW.archive_pending END`;
const finalBroadcast=`CASE WHEN NEW.account_key=OLD.account_key AND ${enabled} AND (${changed}) AND NEW.broadcast_id IS OLD.broadcast_id THEN NULL ELSE NEW.broadcast_id END`;
const normalize=`(${finalPending}) IS NOT NEW.pending_archives OR (${finalFlag}) IS NOT NEW.archive_pending OR (${finalBroadcast}) IS NOT NEW.broadcast_id`;
export const externalLiveObservationSchemaStatements=[
 {id:'external-live-archive-guard',sql:`CREATE TABLE ${guard}(id INTEGER PRIMARY KEY CHECK(id=1)) STRICT`},
 {id:'external-live-archive-insert-bound',sql:`CREATE TRIGGER app_external_live_archive_insert_bound AFTER INSERT ON ${q} BEGIN SELECT CASE WHEN NOT (${valid('NEW.pending_archives')}) THEN RAISE(ABORT,'external_live_pending_archives_bound') END; END`},
 // SQLite cannot assign NEW before a CHECK. Normalize in the same statement,
 // then enforce the original bound; no intermediate state can commit. The
 // private guard prevents re-entering this normalization's own UPDATE.
 {id:'external-live-archive-preserve',sql:`CREATE TRIGGER app_external_live_archive_preserve AFTER UPDATE OF current_stream_id,account_key,state,pending_archives ON ${q}
 WHEN NOT EXISTS(SELECT 1 FROM ${guard}) BEGIN
 SELECT CASE WHEN NEW.account_key=OLD.account_key AND ${enabled} AND json_type(NEW.pending_archives)<>'array' THEN RAISE(ABORT,'external archive array shape') END;
 INSERT INTO ${guard} SELECT 1 WHERE ${normalize};
 SELECT CASE WHEN NEW.account_key=OLD.account_key AND ${enabled} AND EXISTS(SELECT 1 FROM json_each(NEW.pending_archives) w WHERE json_extract(w.value,'$.expiresAt') IS NOT NULL AND julianday(json_extract(w.value,'$.expiresAt')) IS NULL) THEN RAISE(ABORT,'invalid external archive expiry') END;
 UPDATE ${q} SET pending_archives=${finalPending},archive_pending=${finalFlag},broadcast_id=${finalBroadcast}
 WHERE external_streamer_id=NEW.external_streamer_id AND platform=NEW.platform AND EXISTS(SELECT 1 FROM ${guard});
 SELECT CASE WHEN NOT (SELECT ${valid('pending_archives')} FROM ${q} WHERE external_streamer_id=NEW.external_streamer_id AND platform=NEW.platform) THEN RAISE(ABORT,'external_live_pending_archives_bound') END;
 DELETE FROM ${guard};END`},
];
const account='(SELECT account_key FROM app_external_live_accounts WHERE external_streamer_id=NEW.external_streamer_id AND platform=NEW.platform)';
const fresh=`${liveActive} AND ${account} IS NOT NULL AND NEW.last_polled_at IS NOT NULL AND NEW.last_polled_at>=${liveShift(clock,'-5 minutes')} AND NEW.last_polled_at<=${liveShift(clock,'+1 minute')}`;
const isLive=`NEW.status='live' AND NEW.actual_start_at IS NOT NULL AND NEW.expires_at>${clock}`;
for(const event of ['INSERT','UPDATE OF status,last_polled_at'])externalLiveObservationSchemaStatements.push({id:'external-live-observation-'+event,sql:`CREATE TRIGGER app_external_live_observation_${event==='INSERT'?'insert':'update'} AFTER ${event} ON public__external_stream WHEN ${fresh} BEGIN
 INSERT INTO ${q}(external_streamer_id,platform,account_key,current_stream_id,state,checked_at,next_check_at,wanted_until)
 SELECT NEW.external_streamer_id,NEW.platform,${account},NEW.id,'live',NEW.last_polled_at,${liveShift(clock,'+20 minutes')},${liveShift(clock,'+1 hour')} WHERE ${isLive}
 ON CONFLICT(external_streamer_id,platform) DO UPDATE SET current_stream_id=NEW.id,state='live',checked_at=NEW.last_polled_at,revision=${liveRevision('revision')},archive_pending=(NEW.platform='twitch'),next_check_at=min(next_check_at,${liveShift(clock,'+20 minutes')})
 WHERE account_key=${account} AND (checked_at IS NULL OR NEW.last_polled_at>=checked_at) AND NOT EXISTS(SELECT 1 FROM public__external_stream x WHERE x.id=current_stream_id AND x.actual_start_at>NEW.actual_start_at);
 UPDATE public__stream_collaborator SET external_youtube_stream_id=CASE WHEN NEW.platform='youtube' THEN NEW.id ELSE external_youtube_stream_id END,external_twitch_stream_id=CASE WHEN NEW.platform='twitch' THEN NEW.id ELSE external_twitch_stream_id END
 WHERE ${isLive} AND EXISTS(SELECT 1 FROM ${q} WHERE external_streamer_id=NEW.external_streamer_id AND platform=NEW.platform AND current_stream_id=NEW.id)
 AND external_streamer_id=NEW.external_streamer_id AND review_status<>'rejected' AND stream_id=NEW.detected_via_stream_id
 AND EXISTS(SELECT 1 FROM public__stream h JOIN public__channel c ON c.id=h.channel_id WHERE h.id=stream_id AND h.status='live' AND h.is_hidden=0 AND c.is_active=1 AND c.review_status='approved' AND coalesce(h.actual_start_at,h.scheduled_start_at) BETWEEN ${liveShift('NEW.actual_start_at','-6 hours')} AND ${liveShift('NEW.actual_start_at','+6 hours')});
 UPDATE ${q} SET state='offline',checked_at=NEW.last_polled_at,revision=${liveRevision('revision')},next_check_at=CASE WHEN failures>0 THEN next_check_at WHEN ${liveNextAttempt()}<${liveStartWindow(q+'.external_streamer_id')} THEN ${liveNextAttempt()} ELSE ${liveShift(clock,'+2 minutes')} END
 WHERE NEW.status='ended' AND external_streamer_id=NEW.external_streamer_id AND platform=NEW.platform AND account_key=${account} AND current_stream_id=NEW.id AND checked_at<=NEW.last_polled_at;
 END`});

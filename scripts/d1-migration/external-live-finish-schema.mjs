import {INGEST_CLOCK_SQL as clock} from './ingest-schema.mjs';
import {YOUTUBE_CLOCK_MS} from './youtube-admission-schema.mjs';
import {liveShift as shift,liveRevision as revision,liveActive as active,liveInstant as instant,liveStartWindow,liveNextAttempt} from './external-live-observation-schema.mjs';
const cmd='app_external_live_finish',q='public__external_streamer_live_state',b='public__external_stream';
const field=name=>`(SELECT ${name} FROM ${cmd} WHERE id=1)`;
const p=key=>`(SELECT json_extract(request,'$.${key}') FROM ${cmd} WHERE id=1)`;
const prior=key=>`(SELECT json_extract(prior,'$.${key}') FROM ${cmd} WHERE id=1)`;
const ready=`${field('mode')}='ready'`;
const own=`external_streamer_id=${p('owner')} AND platform=${p('platform')}`;
const work=key=>`json_extract(${field('work')},'$.${key}')`;
const archive=key=>`json_extract(${field('archive')},'$.${key}')`;
const lastFive=(value,after)=>`(SELECT coalesce(json_group_array(json(value)),'[]') FROM(SELECT value FROM(SELECT value,key FROM json_each(${value}) WHERE ${instant("json_extract(value,'$.expiresAt')",3)}>${instant(after,3)} ORDER BY CAST(key AS INTEGER) DESC LIMIT 5) ORDER BY CAST(key AS INTEGER)))`;
const numeric=value=>`${value}<>'' AND ${value} NOT GLOB '*[^0-9]*'`;
const priorEnded=`${p('platform')}='twitch' AND ${prior('current')} IS NOT NULL AND (${p('liveCount')}=0 OR CASE WHEN coalesce(${prior('broadcast')},'')<>'' THEN ${p('pick.broadcast')} IS NOT ${prior('broadcast')} ELSE ${prior('start')} IS NULL OR substr(${p('pick.start')},1,23) IS NOT substr(${prior('start')},1,23) END)`;
const expiredCurrent=`EXISTS(SELECT 1 FROM json_each(${prior('pending')}) w WHERE json_extract(w.value,'$.broadcastId')=${field('broadcast_id')} AND ${instant("json_extract(w.value,'$.expiresAt')",3)}<=${instant(p('observed'),3)})`;
const existingLive=`SELECT id FROM ${b} WHERE external_streamer_id=${p('owner')} AND platform='twitch' AND status='live' AND actual_start_at=${p('pick.start')} AND expires_at>${clock} ORDER BY created_at LIMIT 1`;
const appendOriginal=`json_insert(pending,'$[#]',json_object('streamId',${prior('current')},'broadcastId',broadcast_id,'expiresAt',${shift(p('observed'),'+36 hours')}))`;
const host=`SELECT s.id FROM public__stream_collaborator sc JOIN public__stream s ON s.id=sc.stream_id JOIN public__channel c ON c.id=s.channel_id WHERE sc.external_streamer_id=${p('owner')} AND sc.review_status<>'rejected' AND s.status='live' AND s.is_hidden=0 AND c.is_active=1 AND c.review_status='approved' ORDER BY s.actual_start_at DESC NULLS LAST LIMIT 1`;
const steps=[
 `UPDATE ${cmd} SET started_ms=${YOUTUBE_CLOCK_MS},mode='invalid',wire='false',prior=(SELECT json_object('current',s.current_stream_id,'broadcast',s.broadcast_id,'archive',s.archive_pending,'pending',json(s.pending_archives),'start',x.actual_start_at,'status',x.status)
 FROM ${q} s JOIN app_external_live_accounts a ON a.external_streamer_id=s.external_streamer_id AND a.platform=s.platform AND a.account_key=s.account_key LEFT JOIN ${b} x ON x.id=s.current_stream_id
 WHERE s.external_streamer_id=${p('owner')} AND s.platform=${p('platform')} AND s.account_key=${p('account')} AND s.lease_token=${p('token')} AND s.lease_until>${clock} AND s.revision=CAST(${p('revision')} AS INTEGER) AND ${active}) WHERE id=NEW.id;`,
 `UPDATE ${cmd} SET mode=CASE WHEN ${p('unavailable')} THEN 'unavailable' ELSE 'ready' END WHERE prior IS NOT NULL;`,
 `UPDATE ${q} SET lease_token=NULL,lease_until=NULL WHERE ${own} AND lease_token=${p('token')} AND ${field('mode')}='invalid';`,
 `UPDATE ${q} SET state=CASE WHEN ${p('deferred')} THEN state ELSE 'unavailable' END,failures=min(failures+1,100),revision=${revision('revision')},lease_token=NULL,lease_until=NULL,next_check_at=${shift(clock,'+20 minutes')} WHERE ${own} AND ${field('mode')}='unavailable';`,
 `UPDATE ${cmd} SET wire='true' WHERE mode='unavailable';`,
 `SELECT CASE WHEN ${ready} AND (${p('observedMs')} IS NULL OR abs(${field('started_ms')}-${p('observedMs')})>60000) THEN RAISE(ABORT,'External live observation is not current') END;`,
 `UPDATE ${cmd} SET mode='stale' WHERE mode='ready' AND ${p('pick.status')}='live' AND ${prior('status')}='live' AND substr(${prior('start')},1,23)>substr(${p('pick.start')},1,23);`,
 `UPDATE ${q} SET lease_token=NULL,lease_until=NULL,next_check_at=${shift(clock,'+2 minutes')} WHERE ${own} AND ${field('mode')}='stale';`,
 `UPDATE ${cmd} SET current_id=${prior('current')},broadcast_id=nullif(${prior('broadcast')},''),archive_pending=${prior('archive')},pending=${lastFive(prior('pending'),p('observed'))},prior_ended=coalesce((${priorEnded}),0) WHERE mode='ready';`,
 `UPDATE ${cmd} SET archive_pending=0 WHERE mode='ready' AND prior_ended=1 AND ${expiredCurrent};`,
 `UPDATE ${cmd} SET pending=${lastFive(appendOriginal,p('observed'))} WHERE mode='ready' AND prior_ended=1 AND archive_pending=1 AND (${numeric('broadcast_id')}) AND NOT EXISTS(SELECT 1 FROM json_each(pending) w WHERE json_extract(w.value,'$.broadcastId')=broadcast_id);`,
 `UPDATE ${b} SET status='ended',updated_at=${clock},expires_at=CASE WHEN platform_video_id=${prior('broadcast')} THEN ${clock} ELSE expires_at END,last_polled_at=${p('observed')} WHERE id=${prior('current')} AND status='live' AND ${ready} AND ${field('prior_ended')}=1;`,
 `UPDATE ${cmd} SET archive_work=(SELECT coalesce(json_group_array(json(value)),'[]') FROM json_each(pending) w WHERE EXISTS(SELECT 1 FROM json_each(${p('archives')}) a WHERE json_extract(a.value,'$.broadcast')=json_extract(w.value,'$.broadcastId'))) WHERE mode='ready' AND pending<>'[]';`,
 `SELECT CASE WHEN ${ready} AND (SELECT count(*) FROM(SELECT 1 FROM public__stream_collaborator sc WHERE sc.external_streamer_id=${p('owner')} AND (
 sc.external_twitch_stream_id IN(SELECT lower(json_extract(w.value,'$.streamId')) FROM json_each(${field('archive_work')}) w)
 OR (${p('pick.status')}='live' AND sc.review_status<>'rejected' AND EXISTS(SELECT 1 FROM public__stream h JOIN public__channel c ON c.id=h.channel_id WHERE h.id=sc.stream_id AND h.status='live' AND h.is_hidden=0 AND c.is_active=1 AND c.review_status='approved' AND coalesce(h.actual_start_at,h.scheduled_start_at) BETWEEN ${shift(p('pick.start'),'-6 hours')} AND ${shift(p('pick.start'),'+6 hours')}))) LIMIT 513))>512 THEN RAISE(ABORT,'external live relationship bound') END;`,
];
// Unroll the source's <=5 recovery records. Capture the original work list so
// removing an earlier recovered item does not skip a later one.
for(let i=0;i<5;i++){const recover=`${ready} AND json_extract(${field('archive_work')},'$[${i}]') IS NOT NULL`;steps.push(...[
 `UPDATE ${cmd} SET work=json_extract(archive_work,'$[${i}]'),archive_id=NULL WHERE mode='ready';`,
 `UPDATE ${cmd} SET archive=(SELECT value FROM json_each(${p('archives')}) a WHERE json_extract(a.value,'$.broadcast')=${work('broadcastId')} ORDER BY CAST(a.key AS INTEGER) LIMIT 1) WHERE mode='ready';`,
 `INSERT INTO ${b}(external_streamer_id,platform,platform_video_id,title,thumbnail_url,status,actual_start_at,actual_end_at,detected_via_stream_id,expires_at,last_polled_at)
 SELECT ${p('owner')},'twitch',${archive('video')},${archive('title')},${archive('thumbnail')},'ended',${archive('start')},${archive('end')},original.detected_via_stream_id,${shift(p('observed'),'+36 hours')},${p('observed')}
 FROM ${b} original WHERE ${ready} AND ${field('archive')} IS NOT NULL AND original.id=lower(${work('streamId')}) AND original.external_streamer_id=${p('owner')} AND original.platform='twitch'
 ON CONFLICT(platform,platform_video_id) DO UPDATE SET status='ended',actual_end_at=excluded.actual_end_at,last_polled_at=excluded.last_polled_at,expires_at=excluded.expires_at,updated_at=${clock}
 WHERE external_streamer_id=excluded.external_streamer_id AND (last_polled_at IS NULL OR last_polled_at<=excluded.last_polled_at);`,
 `UPDATE ${cmd} SET archive_id=CASE WHEN changes()>0 THEN(SELECT id FROM ${b} WHERE platform='twitch' AND platform_video_id=${archive('video')}) END WHERE mode='ready';`,
 `UPDATE public__stream_collaborator SET external_twitch_stream_id=${field('archive_id')} WHERE ${ready} AND ${field('archive_id')} IS NOT NULL AND external_streamer_id=${p('owner')} AND external_twitch_stream_id=lower(${work('streamId')});`,
 `UPDATE ${cmd} SET current_id=CASE WHEN current_id=${work('streamId')} THEN archive_id ELSE current_id END,archive_pending=CASE WHEN current_id=${work('streamId')} THEN 0 ELSE archive_pending END,
 pending=(SELECT coalesce(json_group_array(json(value)),'[]') FROM json_each(pending) w WHERE json_extract(w.value,'$.broadcastId') IS NOT ${work('broadcastId')}) WHERE mode='ready' AND archive_id IS NOT NULL;`,
].map(sql=>sql.replaceAll(ready,recover).replaceAll("WHERE mode='ready'",`WHERE ${recover}`)));}

steps.push(
 `UPDATE ${cmd} SET pick_id=(${existingLive}) WHERE mode='ready' AND ${p('platform')}='twitch' AND ${p('pick.status')}='live';`,
 `UPDATE ${b} SET last_polled_at=max(coalesce(last_polled_at,${p('observed')}),${p('observed')}),updated_at=${clock} WHERE id=${field('pick_id')} AND ${ready};`,
 `INSERT INTO ${b}(external_streamer_id,platform,platform_video_id,title,description,thumbnail_url,status,scheduled_start_at,actual_start_at,detected_via_stream_id,expires_at,last_polled_at)
 SELECT ${p('owner')},${p('platform')},${p('pick.video')},${p('pick.title')},NULL,${p('pick.thumbnail')},${p('pick.status')},${p('pick.scheduled')},${p('pick.start')},CASE WHEN ${p('liveCount')}=1 THEN(${host}) END,${shift(`coalesce(${p('pick.start')},${p('pick.scheduled')},${p('observed')})`,'+36 hours')},${p('observed')}
 WHERE ${ready} AND ${p('pick')} IS NOT NULL AND ${field('pick_id')} IS NULL
 ON CONFLICT(platform,platform_video_id) DO UPDATE SET status=excluded.status,title=excluded.title,thumbnail_url=excluded.thumbnail_url,actual_start_at=coalesce(excluded.actual_start_at,actual_start_at),actual_end_at=NULL,last_polled_at=excluded.last_polled_at,expires_at=excluded.expires_at,updated_at=${clock}
 WHERE external_streamer_id=excluded.external_streamer_id AND (last_polled_at IS NULL OR last_polled_at<=excluded.last_polled_at);`,
 `SELECT CASE WHEN ${ready} AND ${p('pick')} IS NOT NULL AND ${field('pick_id')} IS NULL AND changes()=0 THEN RAISE(ABORT,'External broadcast identity or observation conflict') END;`,
 `UPDATE ${cmd} SET pick_id=(SELECT id FROM ${b} WHERE platform=${p('platform')} AND platform_video_id=${p('pick.video')}) WHERE mode='ready' AND ${p('pick')} IS NOT NULL AND pick_id IS NULL;`,
 `UPDATE ${cmd} SET current_id=pick_id,broadcast_id=CASE WHEN ${p('platform')}='twitch' THEN coalesce(${p('pick.broadcast')},${p('pick.video')}) ELSE ${p('pick.video')} END,archive_pending=(${p('platform')}='twitch' AND ${p('pick.status')}='live' AND NOT ${p('pick.archive')}) WHERE mode='ready' AND ${p('pick')} IS NOT NULL;`,
);
for(let i=0;i<5;i++)steps.push(`UPDATE ${b} SET status='ended',actual_end_at=${p(`ended[${i}].end`)},last_polled_at=${p('observed')},updated_at=${clock} WHERE ${ready} AND ${own} AND platform_video_id=${p(`ended[${i}].video`)} AND status<>'ended' AND(last_polled_at IS NULL OR last_polled_at<=${p('observed')});`);
steps.push(
 `UPDATE ${q} SET current_stream_id=${field('current_id')},broadcast_id=${field('broadcast_id')},archive_pending=${field('archive_pending')},pending_archives=${field('pending')},state=CASE WHEN ${p('liveCount')}>0 THEN 'live' ELSE 'offline' END,checked_at=${p('observed')},failures=0,revision=${revision('revision')},lease_token=NULL,lease_until=NULL,
 next_check_at=CASE WHEN ${liveNextAttempt()}<${liveStartWindow(q+'.external_streamer_id')} THEN ${liveNextAttempt()} ELSE ${shift(clock,'+20 minutes')} END,wanted_until=CASE WHEN ${p('viewer')} THEN min(wanted_until,${clock}) ELSE wanted_until END WHERE ${own} AND ${ready};`,
 `UPDATE public__stream_collaborator SET external_youtube_stream_id=CASE WHEN ${p('platform')}='youtube' THEN ${field('current_id')} ELSE external_youtube_stream_id END,external_twitch_stream_id=CASE WHEN ${p('platform')}='twitch' THEN ${field('current_id')} ELSE external_twitch_stream_id END
 WHERE ${ready} AND ${p('liveCount')}=1 AND ${field('current_id')} IS NOT NULL AND external_streamer_id=${p('owner')} AND review_status<>'rejected'
 AND CASE WHEN ${p('platform')}='youtube' THEN external_youtube_stream_id ELSE external_twitch_stream_id END IS NOT ${field('current_id')}
 AND EXISTS(SELECT 1 FROM public__stream h JOIN public__channel c ON c.id=h.channel_id WHERE h.id=stream_id AND h.status='live' AND h.is_hidden=0 AND c.is_active=1 AND c.review_status='approved' AND coalesce(h.actual_start_at,h.scheduled_start_at) BETWEEN ${shift(p('liveStart'),'-6 hours')} AND ${shift(p('liveStart'),'+6 hours')});`,
 `UPDATE ${cmd} SET wire='true' WHERE mode='ready';`,
);
// releaseExternalLive (#1363): every listed lease under its own token, nothing
// else written; `released` is the source's count of updated rows.
const release='app_external_live_release';
const leases=`(SELECT json_extract(l.value,'$[0]'),json_extract(l.value,'$[1]'),json_extract(l.value,'$[2]') FROM ${release} r,json_each(r.request) l WHERE r.id=1)`;
const canonical=v=>`length(${v})=36 AND substr(${v},9,1)='-' AND substr(${v},14,1)='-' AND substr(${v},19,1)='-' AND substr(${v},24,1)='-' AND length(replace(${v},'-',''))=32 AND ${v} NOT GLOB '*[^0-9a-f-]*'`;
const releaseShape=`EXISTS(SELECT 1 FROM json_each(NEW.request) l WHERE l.type<>'array' OR json_array_length(l.value)<>3 OR json_type(l.value,'$[0]') IS NOT 'text' OR json_type(l.value,'$[2]') IS NOT 'text'
 OR coalesce(json_extract(l.value,'$[1]'),'') NOT IN('youtube','twitch') OR json_type(l.value,'$[1]') IS NOT 'text' OR NOT (${canonical("json_extract(l.value,'$[0]')")}) OR NOT (${canonical("json_extract(l.value,'$[2]')")}))`;
export const externalLiveFinishSchemaStatements=[
 {id:'external-live-finish',sql:`CREATE TABLE ${cmd}(id INTEGER PRIMARY KEY CHECK(id=1),request_id TEXT NOT NULL,request TEXT NOT NULL CHECK(json_valid(request) AND length(CAST(request AS BLOB))<=262144),started_ms INTEGER,final_ms INTEGER,wire TEXT CHECK(wire IN('true','false')),mode TEXT,prior TEXT,current_id TEXT,broadcast_id TEXT,archive_pending INTEGER,pending TEXT,prior_ended INTEGER,archive_work TEXT,work TEXT,archive TEXT,archive_id TEXT,pick_id TEXT) STRICT`},
 {id:'external-live-finish-apply',sql:`CREATE TRIGGER app_external_live_finish_apply AFTER INSERT ON ${cmd} BEGIN ${steps.join('\n')} END`},
 {id:'external-live-finish-final',sql:`CREATE TRIGGER app_external_live_finish_final AFTER UPDATE OF final_ms ON ${cmd} BEGIN SELECT CASE WHEN NEW.final_ms IS NULL OR NEW.final_ms<NEW.started_ms OR NEW.final_ms>=NEW.started_ms+5000 THEN RAISE(ABORT,'expired external live completion') END;DELETE FROM ${cmd} WHERE id=NEW.id;END`},
 {id:'external-live-release',sql:`CREATE TABLE ${release}(id INTEGER PRIMARY KEY CHECK(id=1),request_id TEXT NOT NULL,request TEXT NOT NULL CHECK(json_valid(request) AND json_type(request)='array' AND json_array_length(request) BETWEEN 1 AND 32 AND length(CAST(request AS BLOB))<=8192),started_ms INTEGER,final_ms INTEGER,released INTEGER) STRICT`},
 {id:'external-live-release-apply',sql:`CREATE TRIGGER app_external_live_release_apply AFTER INSERT ON ${release} BEGIN
 SELECT CASE WHEN ${releaseShape} THEN RAISE(ABORT,'invalid external live release command') END;
 UPDATE ${release} SET started_ms=${YOUTUBE_CLOCK_MS},released=(SELECT count(*) FROM ${q} WHERE (external_streamer_id,platform,lease_token) IN ${leases}) WHERE id=NEW.id;
 UPDATE ${q} SET lease_token=NULL,lease_until=NULL WHERE (external_streamer_id,platform,lease_token) IN ${leases};
 END`},
 {id:'external-live-release-final',sql:`CREATE TRIGGER app_external_live_release_final AFTER UPDATE OF final_ms ON ${release} BEGIN SELECT CASE WHEN NEW.final_ms IS NULL OR NEW.final_ms<NEW.started_ms OR NEW.final_ms>=NEW.started_ms+1000 THEN RAISE(ABORT,'expired external live release') END;DELETE FROM ${release} WHERE id=NEW.id;END`},
];

import {INGEST_CLOCK_SQL as clock} from './ingest-schema.mjs';
import {liveShift,liveInstant} from './external-live-observation-schema.mjs';
const table='app_correction_twitch';
const field=path=>`json_extract(request,'$.${path}')`,req=path=>`(SELECT ${field(path)} FROM ${table} WHERE id=1)`;
const value=col=>`(SELECT ${col} FROM ${table} WHERE id=1)`;
const host=`SELECT s.id FROM public__stream s JOIN public__channel c ON c.id=s.channel_id JOIN app_correction_revision r ON r.stream_id=s.id WHERE s.id=${req('stream_id')} AND s.status IN('live','scheduled') AND s.is_hidden=0 AND c.is_active=1 AND c.review_status='approved'`;
const chip=`EXISTS(SELECT 1 FROM public__stream_collaborator WHERE stream_id=${req('stream_id')} AND external_streamer_id=${req('external_streamer_id')})`;
// Input handles are ASCII. Kelvin sign is the only non-ASCII scalar whose JS
// lowercase is a single ASCII handle character; dotted-I instead expands and
// must fail this final JS-equivalent comparison, even though PostgreSQL folds it.
const jsHandle=v=>`lower(replace(${v},char(8490),'K'))`;
const sameIdentity=`EXISTS(SELECT 1 FROM app_correction_twitch_person p WHERE p.external_streamer_id=${req('external_streamer_id')} AND p.broadcaster_id=${req('broadcaster_id')} AND ${jsHandle('p.handle')}=lower(${req('handle')}) AND ${chip})`;
const pgHandle=(slot)=>`EXISTS(SELECT 1 FROM app_external_identity_key k WHERE k.owner_id=person.id AND k.lane='${slot}' AND k.value=lower(${field('handle')}))`;
const liveTarget=`SELECT e.id FROM app_correction_twitch_person p JOIN public__external_stream e ON e.id=p.ready_id WHERE p.external_streamer_id=${req('external_streamer_id')} AND ${sameIdentity} AND ${liveInstant('e.actual_start_at',3)}>=${req('started_js_ms')}`;
export const correctionTwitchSchemaStatements=[
 {id:'correction-twitch-person',sql:`CREATE VIEW app_correction_twitch_person AS SELECT person.id external_streamer_id,
 CASE WHEN person.platform='twitch' THEN person.platform_channel_id ELSE person.secondary_channel_id END broadcaster_id,
 CASE WHEN person.platform='twitch' THEN person.platform_handle ELSE person.secondary_handle END handle,
 (SELECT id FROM public__external_stream ready WHERE ready.external_streamer_id=person.id AND ready.platform='twitch' AND ready.status='live' AND ready.expires_at>${clock} AND length(ready.platform_video_id) BETWEEN 1 AND 32 AND ready.platform_video_id NOT GLOB '*[^0-9]*' ORDER BY ready.actual_start_at DESC NULLS LAST LIMIT 1) ready_id
 FROM public__external_streamer person WHERE person.review_status='approved' AND(person.platform='twitch' OR person.secondary_platform='twitch')
 AND length(CASE WHEN person.platform='twitch' THEN person.platform_channel_id ELSE person.secondary_channel_id END)<=32
 AND length(CASE WHEN person.platform='twitch' THEN person.platform_handle ELSE person.secondary_handle END)<=25`},
 {id:'correction-twitch-command',sql:`CREATE TABLE ${table}(id INTEGER PRIMARY KEY CHECK(id=1),request TEXT NOT NULL CHECK(json_valid(request) AND length(CAST(request AS BLOB))<=16384),started_ms INTEGER NOT NULL,final_ms INTEGER,status TEXT NOT NULL DEFAULT 'pending',changed INTEGER NOT NULL DEFAULT 0,page_id TEXT,wire TEXT) STRICT`},
 {id:'correction-twitch-apply',sql:`CREATE TRIGGER app_correction_twitch_apply AFTER INSERT ON ${table} BEGIN
 UPDATE ${table} SET status=CASE WHEN NOT EXISTS(${host}) THEN 'out_of_scope'
 WHEN(SELECT host_revision FROM app_correction_revision WHERE stream_id=${req('stream_id')}) IS NOT ${req('host_revision')} THEN 'stale'
 WHEN NOT(${field('observed_at')} BETWEEN ${liveShift(clock,'-5 minutes')} AND ${clock} AND ${field('started_at')}<=${field('observed_at')} AND ${liveShift(field('started_at'),'+36 hours')}>${clock}) THEN 'invalid_live_evidence' ELSE 'pending' END WHERE id=1;
 INSERT INTO public__external_stream(external_streamer_id,platform,platform_video_id,title,thumbnail_url,status,actual_start_at,actual_end_at,detected_via_stream_id,expires_at,last_polled_at)
 SELECT ${field('external_streamer_id')},'twitch',${field('broadcast_id')},substr(${field('title')},1,512),substr(${field('thumbnail_url')},1,2048),'live',${field('started_at')},NULL,${field('stream_id')},${liveShift(field('started_at'),'+36 hours')},${field('observed_at')}
 FROM ${table} JOIN public__external_streamer person ON person.id=${field('external_streamer_id')} WHERE ${table}.id=1 AND status='pending' AND person.review_status='approved' AND ${chip}
 AND((person.platform='twitch' AND person.platform_channel_id=${field('broadcaster_id')} AND ${pgHandle('platform_handle')}) OR(person.secondary_platform='twitch' AND person.secondary_channel_id=${field('broadcaster_id')} AND ${pgHandle('secondary_handle')}))
 AND(${field('expected_updated_at')} IS NULL OR EXISTS(SELECT 1 FROM public__external_stream target WHERE target.platform='twitch' AND target.platform_video_id=${field('broadcast_id')} AND target.updated_at=${field('expected_updated_at')}))
 AND NOT EXISTS(SELECT 1 FROM public__external_stream ready WHERE ready.external_streamer_id=${field('external_streamer_id')} AND ready.platform='twitch' AND ready.status='live' AND ready.expires_at>${clock} AND ready.actual_start_at>=${field('started_at')})
 AND NOT EXISTS(SELECT 1 FROM public__external_stream newer WHERE newer.external_streamer_id=${field('external_streamer_id')} AND newer.platform='twitch' AND newer.last_polled_at>${field('observed_at')})
 ON CONFLICT(platform,platform_video_id) DO UPDATE SET status='live',actual_start_at=excluded.actual_start_at,actual_end_at=NULL,expires_at=excluded.expires_at,last_polled_at=excluded.last_polled_at,updated_at=${clock}
 WHERE public__external_stream.external_streamer_id=excluded.external_streamer_id AND public__external_stream.updated_at=${req('expected_updated_at')}
 AND(public__external_stream.last_polled_at IS NULL OR public__external_stream.last_polled_at<=excluded.last_polled_at)
 AND(public__external_stream.actual_start_at IS NULL OR public__external_stream.actual_start_at=excluded.actual_start_at);
 UPDATE ${table} SET changed=changes() WHERE id=1 AND status='pending';
 SELECT CASE WHEN ${value('changed')}=1 AND NOT ${sameIdentity} THEN RAISE(ABORT,'Identity changed; correction rolled back') END;
 UPDATE ${table} SET page_id=CASE WHEN changed=1 THEN(SELECT id FROM public__external_stream WHERE platform='twitch' AND platform_video_id=${req('broadcast_id')}) ELSE(${liveTarget}) END WHERE id=1 AND status='pending';
 UPDATE ${table} SET status=CASE WHEN changed=1 THEN 'applied' WHEN page_id IS NOT NULL THEN 'unchanged' ELSE 'stale_or_ineligible' END WHERE id=1 AND status='pending';
 UPDATE ${table} SET wire=CASE WHEN page_id IS NULL THEN json_object('status',status,'changed',changed) ELSE json_object('status',status,'changed',changed,'live_page',json((SELECT json_object('id',id,'platform_video_id',platform_video_id,'status','live','watch_path','/watch/twitch/'||platform_video_id) FROM public__external_stream WHERE id=page_id))) END WHERE id=1;END`},
 {id:'correction-twitch-finish',sql:`CREATE TRIGGER app_correction_twitch_finish AFTER UPDATE OF final_ms ON ${table} BEGIN
 SELECT CASE WHEN NEW.final_ms>=NEW.started_ms+3000 OR NEW.status='pending' OR NEW.changed NOT IN(0,1) OR NEW.wire IS NULL THEN RAISE(ABORT,'Twitch correction expired or incomplete') END;
 SELECT CASE WHEN NEW.status='applied' AND(NOT EXISTS(${host}) OR(SELECT host_revision FROM app_correction_revision WHERE stream_id=${req('stream_id')}) IS NOT ${req('host_revision')} OR NOT ${sameIdentity}) THEN RAISE(ABORT,'Host or identity changed; correction rolled back') END;
 DELETE FROM ${table} WHERE id=NEW.id;END`},
];

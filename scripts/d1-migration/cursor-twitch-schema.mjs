import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {INGEST_CLOCK_SQL as clock} from './ingest-schema.mjs';
import {liveShift} from './external-live-observation-schema.mjs';
import {identityTextProfile} from './external-identity-schema.mjs';
export const cursorTwitchSourceSha256='69512f1375b57f1987087111c3ebdbbc465e976d00ccf0f591e7305687b38e38';
if(createHash('sha256').update(readFileSync(new URL('../../docs/automations/grok-second-pass/twitch-live-upsert.sql',import.meta.url))).digest('hex')!==cursorTwitchSourceSha256)throw Error('Cursor Twitch source statement drift');
const table='app_cursor_twitch',field=path=>`json_extract(request,'$.${path}')`;
const req=path=>`(SELECT ${field(path)} FROM ${table} WHERE id=1)`;
const val=column=>`(SELECT ${column} FROM ${table} WHERE id=1)`;
const batch=val('batch_id'),scheduled=`${val('role')}='grok_second_pass'`;
const owner=`(${scheduled} OR EXISTS(SELECT 1 FROM cursor_review__batches b WHERE b.id=${batch} AND b.owner_id=${val('owner_id')} AND b.state='running' AND b.lease_until>${clock}))`;
const scope=value=>`(${scheduled} OR EXISTS(SELECT 1 FROM cursor_review__batches b,json_each(b.stream_ids) allowed WHERE b.id=${batch} AND allowed.value=${value}))`;
const guardedStatus=value=>`CASE WHEN ${scope(value)} THEN 'live' ELSE json('Cursor Twitch provenance outside batch') END`;
const handle=slot=>`EXISTS(SELECT 1 FROM app_external_identity_key k WHERE k.owner_id=person.id AND k.lane='${slot}' AND k.value=lower(${field('handle')}))`;
const numeric=value=>`length(${value}) BETWEEN 1 AND 32 AND ${value} NOT GLOB '*[^0-9]*'`;
export const cursorTwitchSchemaStatements=[
 {id:'cursor-twitch-command',sql:`CREATE TABLE ${table}(id INTEGER PRIMARY KEY CHECK(id=1),role TEXT NOT NULL CHECK(role IN('cursor_batch_reviewer','grok_second_pass')),batch_id TEXT,owner_id TEXT,request TEXT NOT NULL CHECK(json_valid(request) AND length(CAST(request AS BLOB))<=9216),started_ms INTEGER NOT NULL,final_ms INTEGER,changed INTEGER NOT NULL DEFAULT 0,wire TEXT) STRICT`},
 {id:'cursor-twitch-apply',sql:`CREATE TRIGGER ${table}_apply AFTER INSERT ON ${table} BEGIN
 SELECT CASE WHEN NOT ${owner} THEN RAISE(ABORT,'Cursor Twitch ownership missing or expired') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM app_postgres_text_profile WHERE id='${identityTextProfile.id}') THEN RAISE(ABORT,'Cursor Twitch text profile mismatch') END;
 INSERT INTO public__external_stream(external_streamer_id,platform,platform_video_id,title,thumbnail_url,status,actual_start_at,actual_end_at,detected_via_stream_id,expires_at,last_polled_at)
 SELECT ${field('external_id')},'twitch',${field('broadcast_id')},substr(${field('title')},1,512),substr(${field('thumbnail_url')},1,2048),${guardedStatus(field('host_id'))},${field('started_at')},NULL,${field('host_id')},${liveShift(field('started_at'),'+36 hours')},${field('observed_at')}
 FROM ${table} JOIN public__external_streamer person ON person.id=${field('external_id')} JOIN public__stream host ON host.id=${field('host_id')} JOIN public__channel owner ON owner.id=host.channel_id
 WHERE ${table}.id=1 AND person.review_status='approved' AND host.is_hidden=0 AND host.status IN('live','scheduled') AND owner.is_active=1 AND owner.review_status='approved'
 AND EXISTS(SELECT 1 FROM public__stream_collaborator chip WHERE chip.stream_id=host.id AND chip.external_streamer_id=person.id)
 AND((person.platform='twitch' AND person.platform_channel_id=${field('broadcaster_id')} AND ${handle('platform_handle')}) OR(person.secondary_platform='twitch' AND person.secondary_channel_id=${field('broadcaster_id')} AND ${handle('secondary_handle')}))
 AND ${numeric(field('broadcast_id'))} AND ${numeric(field('broadcaster_id'))} AND length(${field('handle')}) BETWEEN 1 AND 25 AND ${field('handle')} NOT GLOB '*[^A-Za-z0-9_]*'
 AND ${field('observed_at')} BETWEEN ${liveShift(clock,'-5 minutes')} AND ${clock} AND ${field('started_at')}<=${field('observed_at')} AND ${liveShift(field('started_at'),'+36 hours')}>${clock}
 AND(${field('expected_updated_at')} IS NULL OR EXISTS(SELECT 1 FROM public__external_stream target WHERE target.platform='twitch' AND target.platform_video_id=${field('broadcast_id')} AND target.updated_at=${field('expected_updated_at')}))
 AND NOT EXISTS(SELECT 1 FROM public__external_stream ready WHERE ready.external_streamer_id=${field('external_id')} AND ready.platform='twitch' AND ready.status='live' AND ready.expires_at>${clock} AND ready.actual_start_at>=${field('started_at')})
 AND NOT EXISTS(SELECT 1 FROM public__external_stream newer WHERE newer.external_streamer_id=${field('external_id')} AND newer.platform='twitch' AND newer.last_polled_at>${field('observed_at')})
 ON CONFLICT(platform,platform_video_id) DO UPDATE SET status=${guardedStatus('public__external_stream.detected_via_stream_id')},actual_start_at=excluded.actual_start_at,actual_end_at=NULL,expires_at=excluded.expires_at,last_polled_at=excluded.last_polled_at,updated_at=${clock}
 WHERE public__external_stream.external_streamer_id=excluded.external_streamer_id AND public__external_stream.updated_at=${req('expected_updated_at')}
 AND(public__external_stream.last_polled_at IS NULL OR public__external_stream.last_polled_at<=excluded.last_polled_at)
 AND(public__external_stream.actual_start_at IS NULL OR public__external_stream.actual_start_at=excluded.actual_start_at);
 UPDATE ${table} SET changed=changes() WHERE id=1;
 UPDATE ${table} SET wire=json_object('status',CASE WHEN changed=1 THEN 'applied' ELSE 'deferred' END,'applied',changed,'row',CASE WHEN changed=1 THEN json((SELECT json_object('id',id,'platform_video_id',platform_video_id,'status',status) FROM public__external_stream WHERE platform='twitch' AND platform_video_id=${req('broadcast_id')})) ELSE NULL END) WHERE id=1;END`},
 {id:'cursor-twitch-finish',sql:`CREATE TRIGGER ${table}_finish AFTER UPDATE OF final_ms ON ${table} BEGIN
 SELECT CASE WHEN NOT ${owner} OR NEW.final_ms IS NULL OR NEW.final_ms<NEW.started_ms OR NEW.final_ms>=NEW.started_ms+5000 OR NEW.changed NOT IN(0,1) OR NEW.wire IS NULL THEN RAISE(ABORT,'Cursor Twitch command expired or incomplete') END;
 DELETE FROM ${table} WHERE id=1;END`},
];

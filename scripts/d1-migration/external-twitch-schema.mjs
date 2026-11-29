import {INGEST_CLOCK_SQL as clock} from './ingest-schema.mjs';
import {YOUTUBE_CLOCK_MS} from './youtube-admission-schema.mjs';
const table='app_external_twitch_reservation',day='substr('+clock+',1,10)';
export const externalTwitchSchemaStatements=[
 {id:'external-twitch-reservation',sql:`CREATE TABLE ${table}(id INTEGER PRIMARY KEY CHECK(id=1),request_id TEXT NOT NULL,viewer INTEGER NOT NULL CHECK(viewer IN(0,1)),archive INTEGER NOT NULL CHECK(archive IN(0,1)),reason TEXT,day TEXT,started_ms INTEGER,final_ms INTEGER) STRICT`},
 {id:'external-twitch-reservation-apply',sql:`CREATE TRIGGER app_external_twitch_reservation_apply AFTER INSERT ON ${table} BEGIN
 UPDATE ${table} SET started_ms=${YOUTUBE_CLOCK_MS},day=${day},reason=CASE
 WHEN viewer=1 AND EXISTS(SELECT 1 FROM public__external_refresh_viewer_budget WHERE platform='twitch' AND(usage_date>${day} OR(usage_date=${day} AND units_reserved+4>256))) THEN 'viewer'
 WHEN archive=1 AND EXISTS(SELECT 1 FROM public__external_twitch_archive_budget WHERE id=1 AND(usage_date>${day} OR(usage_date=${day} AND units_reserved+4>512))) THEN 'archive'
 WHEN NOT EXISTS(SELECT 1 FROM public__external_live_control WHERE id=1 AND enabled=1) THEN 'disabled'
 WHEN NOT EXISTS(SELECT 1 FROM public__external_live_control WHERE id=1 AND enabled=1 AND(twitch_day<${day} OR(twitch_day=${day} AND twitch_requests+4<=4096))) THEN 'total'
 ELSE 'admitted' END WHERE id=NEW.id;
 INSERT INTO public__external_refresh_viewer_budget(platform,usage_date,units_reserved)
 SELECT 'twitch',day,4 FROM ${table} WHERE reason='admitted' AND viewer=1
 ON CONFLICT(platform) DO UPDATE SET usage_date=excluded.usage_date,units_reserved=CASE WHEN usage_date<excluded.usage_date THEN 4 ELSE units_reserved+4 END;
 INSERT INTO public__external_twitch_archive_budget(id,usage_date,units_reserved)
 SELECT 1,day,4 FROM ${table} WHERE reason='admitted' AND archive=1
 ON CONFLICT(id) DO UPDATE SET usage_date=excluded.usage_date,units_reserved=CASE WHEN usage_date<excluded.usage_date THEN 4 ELSE units_reserved+4 END;
 UPDATE public__external_live_control SET twitch_requests=CASE WHEN twitch_day<(SELECT day FROM ${table}) THEN 4 ELSE twitch_requests+4 END,twitch_day=(SELECT day FROM ${table})
 WHERE id=1 AND EXISTS(SELECT 1 FROM ${table} WHERE reason='admitted');END`},
 {id:'external-twitch-reservation-finish',sql:`CREATE TRIGGER app_external_twitch_reservation_finish AFTER UPDATE OF final_ms ON ${table} BEGIN
 SELECT CASE WHEN NEW.final_ms IS NULL OR NEW.final_ms<NEW.started_ms OR NEW.final_ms>=NEW.started_ms+1000 THEN RAISE(ABORT,'expired Twitch reservation') END;
 DELETE FROM ${table} WHERE id=NEW.id;END`},
];

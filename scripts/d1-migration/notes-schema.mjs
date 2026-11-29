// D1-local capacity only. The imported PostgreSQL cluster measurement remains
// transfer data; it cannot attest this database's physical size.
const clock="CAST(unixepoch('subsec') * 1000 AS INTEGER)",r=k=>`json_extract(request,'$.${k}')`;
export const notesSchemaStatements=[
 {id:'note-capacity',sql:`CREATE TABLE app_note_capacity(id INTEGER PRIMARY KEY CHECK(id=1),
 measured_database_bytes INTEGER NOT NULL DEFAULT 0 CHECK(measured_database_bytes BETWEEN 0 AND 9007199254740991),
 measured_at_ms INTEGER CHECK(measured_at_ms BETWEEN 0 AND 9007199254740991),
 reserved_bytes INTEGER NOT NULL DEFAULT 0 CHECK(reserved_bytes BETWEEN 0 AND 9007199254740991),
 generation INTEGER NOT NULL DEFAULT 0 CHECK(generation BETWEEN 0 AND 9007199254740991)) STRICT`},
 {id:'note-capacity-initialize',sql:'INSERT INTO app_note_capacity(id) VALUES(1)'},
 {id:'note-command',sql:`CREATE TABLE app_note_command(id INTEGER PRIMARY KEY CHECK(id=1),request TEXT NOT NULL CHECK(json_valid(request) AND length(CAST(request AS BLOB))<=16384),outcome TEXT,started_ms INTEGER) STRICT`},
 {id:'note-command-apply',sql:`CREATE TRIGGER app_note_command_apply AFTER INSERT ON app_note_command BEGIN
 UPDATE app_note_command SET started_ms=${clock};
 SELECT CASE WHEN EXISTS(SELECT 1 FROM app_note_command WHERE ${r('sample.now')}>started_ms OR ${r('sample.now')}<started_ms-3000 OR ${r('sample.bytes')}<=0) THEN RAISE(ABORT,'Expired or invalid note size sample') END;
 UPDATE app_note_capacity SET measured_database_bytes=(SELECT ${r('sample.bytes')} FROM app_note_command),
 measured_at_ms=(SELECT ${r('sample.now')} FROM app_note_command),reserved_bytes=0,generation=generation+1
 WHERE id=1 AND generation=(SELECT ${r('sample.generation')} FROM app_note_command)
 AND (measured_at_ms IS NULL OR measured_at_ms<(SELECT started_ms FROM app_note_command)-60000 OR measured_at_ms>(SELECT started_ms FROM app_note_command));
 UPDATE app_note_command SET outcome=(WITH usage AS MATERIALIZED(SELECT
  (SELECT status FROM public__stream WHERE id=${r('input.streamId')}) AS stream_status,
  (SELECT count(*) FROM(SELECT 1 FROM public__stream_note WHERE user_id=${r('input.userId')} LIMIT (SELECT ${r('limits.account')} FROM app_note_command))) AS account_count,
  (SELECT count(*) FROM(SELECT 1 FROM public__stream_note WHERE user_id=${r('input.userId')} AND stream_id=${r('input.streamId')} LIMIT (SELECT ${r('limits.stream')} FROM app_note_command))) AS stream_count,
  (SELECT count(*) FROM(SELECT 1 FROM public__stream_note LIMIT (SELECT ${r('limits.site')} FROM app_note_command))) AS site_count)
 SELECT CASE WHEN stream_status IS NULL THEN 'missing' WHEN stream_status='scheduled' THEN 'scheduled'
  WHEN account_count>=${r('limits.account')} THEN 'account' WHEN stream_count>=${r('limits.stream')} THEN 'stream' WHEN site_count>=${r('limits.site')} THEN 'site'
  WHEN b.id IS NULL THEN 'unavailable'
  WHEN b.measured_at_ms IS NULL OR b.measured_at_ms<started_ms-60000 OR b.measured_at_ms>started_ms THEN 'busy'
  WHEN b.measured_database_bytes<=0 OR b.measured_database_bytes+b.reserved_bytes+16384+2000000>${r('limits.databaseBytes')} THEN 'capacity'
  ELSE 'ok' END FROM usage LEFT JOIN app_note_capacity b ON b.id=1);
 INSERT INTO public__stream_note(id,user_id,stream_id,body,position_seconds)
 SELECT ${r('noteId')},${r('input.userId')},${r('input.streamId')},${r('input.body')},${r('input.positionSeconds')} FROM app_note_command WHERE outcome='ok';
 UPDATE app_note_capacity SET reserved_bytes=reserved_bytes+16384,generation=generation+1 WHERE id=1 AND EXISTS(SELECT 1 FROM app_note_command WHERE outcome='ok');
 END`},
 {id:'note-command-finish',sql:`CREATE TRIGGER app_note_command_finish BEFORE DELETE ON app_note_command BEGIN
 SELECT CASE WHEN ${clock}<OLD.started_ms OR ${clock}>OLD.started_ms+3000 OR ${clock}>json_extract(OLD.request,'$.sample.now')+3000 THEN RAISE(ABORT,'Expired note command') END;
 END`},
];

// Indexes for the operator commands ported from PostgreSQL CLIs.
//
// PostgreSQL answered "this channel's streams within six hours of an anchor"
// by walking every stream of the channel and filtering on an expression. On
// D1 that walk is billed per row, and it is the read behind the 67 MB/run
// cleanup incident, so the anchor is indexed per channel: a lookup reads only
// the streams inside the window. The expression must stay spelled exactly as
// the commands spell it, or SQLite will not match it to the index.
import {INGEST_CLOCK_SQL as clock} from './ingest-schema.mjs';
const later=(value,modifier)=>`(strftime('%Y-%m-%dT%H:%M:%f',${value},'${modifier}') || '000Z')`;
const issued="json_extract(NEW.input,'$.issuedAt')";
export const STREAM_ANCHOR_SQL='coalesce(actual_start_at,scheduled_start_at,created_at)';
export const workerCommandsSchemaStatements=[
 {id:'worker-commands-stream-channel-anchor',sql:'CREATE INDEX app_worker_stream_channel_anchor ON public__stream(channel_id,'+STREAM_ANCHOR_SQL+')'},
 // discover-clip-channels mines the 5,000 newest stored descriptions. With
 // this index that read is the 5,000 rows it asks for, newest first, instead
 // of a sort over the whole clip table.
 {id:'worker-commands-clip-video-published',sql:'CREATE INDEX app_worker_clip_video_published ON public__clip_video(published_at,id) WHERE description IS NOT NULL'},
 // backfill-archives: PostgreSQL writes one channel's archive in one
 // transaction. A long archive is several native ingest commands (1,000
 // streams / 1 MiB each) and too large for one transport request, so its
 // commands are first staged here across several committed calls. Staged rows
 // have no application effect. One final batch then inserts the operation's
 // manifest; its trigger checks that exactly the manifest's commands are
 // staged, feeds them to the ingest protocol in chunk order and removes them,
 // all in that one D1 transaction. A failed or abandoned operation leaves only
 // staged rows: a rerun for the channel replaces them, and they expire with
 // their commands' ten-minute receipts.
 {id:'worker-commands-archive-stage',sql:`CREATE TABLE app_archive_stage (
   operation TEXT NOT NULL CHECK(length(operation)=36),
   chunk INTEGER NOT NULL CHECK(chunk>=0 AND chunk<1000),
   channel_id TEXT NOT NULL,
   id TEXT NOT NULL UNIQUE,
   request_hash TEXT NOT NULL CHECK(length(request_hash)=64 AND request_hash NOT GLOB '*[^0-9a-f]*'),
   input TEXT NOT NULL CHECK(json_valid(input) AND length(CAST(input AS BLOB))<=1048576 AND json_extract(input,'$.channelId') IS channel_id),
   expires_at TEXT NOT NULL,
   PRIMARY KEY(operation,chunk)
 ) STRICT`},
 {id:'worker-commands-archive-stage-age',sql:'CREATE INDEX app_archive_stage_age ON app_archive_stage(expires_at)'},
 {id:'worker-commands-archive-stage-channel',sql:'CREATE INDEX app_archive_stage_channel ON app_archive_stage(channel_id)'},
 // The same issue-time binding as an ingest receipt: a staged command lives at
 // most as long as the command itself may still be applied.
 {id:'worker-commands-archive-stage-admission',sql:`CREATE TRIGGER app_archive_stage_admission BEFORE INSERT ON app_archive_stage BEGIN
   SELECT CASE WHEN NEW.expires_at IS NOT ${later(issued,'+10 minutes')} OR NEW.expires_at<=${clock} OR ${issued}>${later(clock,'+5 seconds')}
     THEN RAISE(ABORT,'expired archive stage') END;
   SELECT CASE WHEN (SELECT count(*) FROM app_archive_stage)>=1024 THEN RAISE(ABORT,'archive stage capacity') END;
 END`},
 // Holds no rows after its own statement: the trigger deletes the manifest row.
 {id:'worker-commands-archive-apply',sql:`CREATE TABLE app_archive_apply (
   operation TEXT PRIMARY KEY NOT NULL CHECK(length(operation)=36),
   manifest TEXT NOT NULL CHECK(json_valid(manifest) AND json_type(manifest)='array' AND json_array_length(manifest) BETWEEN 1 AND 1000)
 ) STRICT`},
 {id:'worker-commands-archive-apply-run',sql:`CREATE TRIGGER app_archive_apply_run AFTER INSERT ON app_archive_apply BEGIN
   SELECT CASE WHEN (SELECT count(*) FROM app_archive_stage WHERE operation=NEW.operation) IS NOT json_array_length(NEW.manifest)
     OR EXISTS(SELECT 1 FROM json_each(NEW.manifest) m LEFT JOIN app_archive_stage s ON s.operation=NEW.operation AND s.chunk=m.key
       WHERE s.id IS NOT json_extract(m.value,'$.id') OR s.request_hash IS NOT json_extract(m.value,'$.hash'))
     THEN RAISE(ABORT,'incomplete archive stage') END;
   INSERT INTO app_ingest_operation(id,request_hash,input,expires_at)
     SELECT id,request_hash,input,expires_at FROM app_archive_stage WHERE operation=NEW.operation ORDER BY chunk;
   DELETE FROM app_archive_stage WHERE operation=NEW.operation;
   DELETE FROM app_archive_apply WHERE operation=NEW.operation;
 END`},
];

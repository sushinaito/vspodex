import {writeFileSync,realpathSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

/** The 'waiting' job stage (2026-11-17). The solo subtitle lane's streams run only
 * while the Gemini plan has room, so they were never stamped 'queued': that stage
 * puts a pending pill on watch pages and stream cards for a stream that may never
 * run. The /subtitles queue then showed "0 queued" while the runner had dozens
 * waiting. The runner now stamps them 'waiting'; the queue lists that stage and
 * the pill readers ignore it.
 *
 * D1's copy of PostgreSQL's CHECK allows only the four original stages, and SQLite
 * cannot alter a CHECK, so the table is rebuilt with the same definition plus one
 * stage: create the next table, copy every row, drop the old one, rename. Nothing
 * else refers to the table (no view, trigger or foreign key; checked in production
 * on 2026-11-17). Apply it by hand, as one `wrangler d1 execute --remote --command`
 * (a failing statement rolls back the whole command: probed on staging D1 on
 * 2026-11-17), to staging and production D1 before the release that stamps the
 * stage (no migrator; see docs/runbook-migrations.md). Rerunning it is harmless:
 * it rebuilds again with the same rows. Code from before the change keeps working
 * on the new table, which only admits one more value. */
export const SUBTITLE_JOB_TABLE='public__subtitle_job_status';
const NEXT='public__subtitle_job_status_next';
const COLUMNS='"platform","platform_video_id","stage","pct","updated_at"';
/** The table as the schema builder makes it from the PostgreSQL catalog (and as production had it). */
export const SUBTITLE_JOB_TABLE_BEFORE=`CREATE TABLE "${SUBTITLE_JOB_TABLE}" (
 "platform" TEXT NOT NULL,
 "platform_video_id" TEXT NOT NULL,
 "stage" TEXT NOT NULL,
 "pct" INTEGER CHECK ("pct" IS NULL OR coalesce(("pct" BETWEEN -32768 AND 32767),0)),
 "updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f','now') || '000Z') CHECK ("updated_at" IS NULL OR coalesce((length("updated_at")=27 AND "updated_at" GLOB '????-??-??T??:??:??.??????Z' AND substr("updated_at",1,4)<>'0000' AND substr("updated_at",21,6) NOT GLOB '*[^0-9]*' AND strftime('%Y-%m-%dT%H:%M:%S',substr("updated_at",1,19)||'Z')=substr("updated_at",1,19)),0)),
 CONSTRAINT "subtitle_job_status_pct_check" CHECK ((((pct IS NULL) OR ((pct >= 0) AND (pct <= 100))))),
 CONSTRAINT "subtitle_job_status_pkey" PRIMARY KEY ("platform","platform_video_id"),
 CONSTRAINT "subtitle_job_status_stage_check" CHECK (((stage IN ('queued', 'downloading', 'asr', 'translating'))))
) STRICT`;
const STAGES_BEFORE="stage IN ('queued', 'downloading', 'asr', 'translating')";
const STAGES_AFTER="stage IN ('queued', 'waiting', 'downloading', 'asr', 'translating')";
/** The same table with the one extra stage. */
export const SUBTITLE_JOB_TABLE_AFTER=SUBTITLE_JOB_TABLE_BEFORE.replace(STAGES_BEFORE,STAGES_AFTER);
if(SUBTITLE_JOB_TABLE_AFTER===SUBTITLE_JOB_TABLE_BEFORE)throw Error('subtitle job stage check not found');

export const subtitleJobWaitingStatements=Object.freeze([
 `DROP TABLE IF EXISTS "${NEXT}"`,
 SUBTITLE_JOB_TABLE_AFTER.replace(`CREATE TABLE "${SUBTITLE_JOB_TABLE}"`,`CREATE TABLE "${NEXT}"`),
 `INSERT INTO "${NEXT}"(${COLUMNS}) SELECT ${COLUMNS} FROM "${SUBTITLE_JOB_TABLE}"`,
 `DROP TABLE "${SUBTITLE_JOB_TABLE}"`,
 `ALTER TABLE "${NEXT}" RENAME TO "${SUBTITLE_JOB_TABLE}"`,
]);
/** One row: whether the table admits 'waiting', and how many rows it holds. */
export const subtitleJobWaitingReadback=`SELECT (SELECT count(*) FROM sqlite_master WHERE type='table' AND name='${SUBTITLE_JOB_TABLE}' AND instr(sql,'''waiting''')>0) AS waiting,
 (SELECT count(*) FROM sqlite_master WHERE name='${NEXT}') AS leftover,(SELECT count(*) FROM "${SUBTITLE_JOB_TABLE}") AS rows`;

// The module URL is percent-encoded and symlink-resolved; argv[1] is neither.
if(process.argv[1]&&import.meta.url===pathToFileURL(realpathSync(process.argv[1])).href){
 const [,,command,out]=process.argv;
 const text=command==='apply'?subtitleJobWaitingStatements.join(';\n'):command==='readback'?subtitleJobWaitingReadback:null;
 if(!text||!out){console.error('usage: subtitle-job-waiting-schema.mjs apply|readback <out.sql>');process.exit(2);}
 writeFileSync(out,text+'\n');
}

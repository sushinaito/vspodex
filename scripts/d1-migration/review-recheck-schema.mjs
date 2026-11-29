import {writeFileSync} from 'node:fs';

/** The instant reviewer's thumbnail check and review rechecks (Oct 14).
 *
 * app_review_recheck: one row per stream an operator asks the cloud instant reviewer to look at again: when (UTC, to the
 * millisecond, "YYYY-MM-DDTHH:MM:SS.SSS", so a request in the same second as a restart is told apart) and why. The reviewer's candidates query reads it (apps/worker/src/review/instant-reviewer.ts,
 * SQL.candidates) and reviews each request made since its process started once, ended streams included; a request made
 * before the process started is not reviewed, so a restart never repeats one. Ask again with INSERT OR REPLACE and a
 * new time. Its requested_at index keeps the reviewer's ten-minute poll for pending requests (SQL.pendingRechecks) a
 * range read as old requests accumulate:
 *   INSERT OR REPLACE INTO app_review_recheck(stream_id,requested_at,reason)
 *   VALUES('<stream id>',strftime('%Y-%m-%dT%H:%M:%f','now'),'<why>');
 *
 * app_review_day_count: the reviewer's durable day counters, one small row per kind and UTC day, taken atomically
 * before the work they bound (SQL.dayTake), so the limits hold across worker restarts (about four a day):
 * thumbnail_check (image checks, 60 a day) and avatar_units (the roster avatar refresh's YouTube channels.list units,
 * 20 a day).
 *
 * app_review_spend: one USD-micro reservation per dispatched instant review request, keyed
 * by UTC day and request id. Unsettled reservations continue to count after a restart.
 * Apply this additive schema before deploying the updated reviewer. For the first
 * activation, use a new UTC day so spend from the older in-memory tracker is not lost.
 *
 * D1 only and additive (no PostgreSQL mirror, no copy-plan table): applied by hand with
 * `wrangler d1 execute --remote --file` before the worker release that reads them (no migrator; see
 * docs/runbook-migrations.md). The reviewer's candidates query fails without the first, and the thumbnail check reports
 * itself unavailable without the counters, so apply them first. A D1 rebuild needs them applied again; their rows are short-lived and need no copy. Times are checked with date()/strftime() and IS (a NULL
 * from an impossible date would pass "="), since D1 refuses LIKE and GLOB patterns over 50 bytes. */
export const reviewRecheckSchemaStatements=Object.freeze([
 {id:'review-recheck',sql:"CREATE TABLE IF NOT EXISTS app_review_recheck(stream_id TEXT NOT NULL PRIMARY KEY,requested_at TEXT NOT NULL CHECK(length(requested_at)=23 AND strftime('%Y-%m-%dT%H:%M:%f',requested_at) IS requested_at),reason TEXT NOT NULL CHECK(length(trim(reason)) BETWEEN 1 AND 400)) WITHOUT ROWID"},
 {id:'review-recheck-requested-at',sql:"CREATE INDEX IF NOT EXISTS app_review_recheck_requested_at ON app_review_recheck(requested_at)"},
 {id:'review-day-count',sql:"CREATE TABLE IF NOT EXISTS app_review_day_count(kind TEXT NOT NULL CHECK(kind IN ('thumbnail_check','avatar_units')),day TEXT NOT NULL CHECK(date(day) IS day),used INTEGER NOT NULL CHECK(used BETWEEN 1 AND 1000),PRIMARY KEY(kind,day)) WITHOUT ROWID"},
 {id:'review-spend',sql:`CREATE TABLE IF NOT EXISTS app_review_spend(
   day TEXT NOT NULL CHECK(date(day) IS day),
   request_id TEXT NOT NULL,
   micros INTEGER NOT NULL CHECK(typeof(micros)='integer' AND micros >= 0),
   PRIMARY KEY(day,request_id)
 ) WITHOUT ROWID`},
].map(Object.freeze));
export const reviewRecheckReadback="SELECT json_object('app_review_recheck',(SELECT count(*) FROM sqlite_master WHERE type='table' AND name='app_review_recheck'),'app_review_recheck_requested_at',(SELECT count(*) FROM sqlite_master WHERE type='index' AND name='app_review_recheck_requested_at'),'app_review_day_count',(SELECT count(*) FROM sqlite_master WHERE type='table' AND name='app_review_day_count'),'app_review_spend',(SELECT count(*) FROM sqlite_master WHERE type='table' AND name='app_review_spend')) installed";

if(import.meta.url===`file://${process.argv[1]}`){
 const [,,command,out]=process.argv;
 if(command==='file'&&out){writeFileSync(out,reviewRecheckSchemaStatements.map(s=>s.sql+';').join('\n')+'\n');console.log(JSON.stringify({file:out,statements:reviewRecheckSchemaStatements.length}));}
 else if(command==='readback'&&out){writeFileSync(out,reviewRecheckReadback+';\n');console.log(JSON.stringify({file:out}));}
 else{console.error('usage: node review-recheck-schema.mjs file|readback <out.sql>');process.exit(2);}
}

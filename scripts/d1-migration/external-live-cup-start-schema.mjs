import {INGEST_CLOCK_SQL as clock} from './ingest-schema.mjs';
import {YOUTUBE_CLOCK_MS} from './youtube-admission-schema.mjs';
import {liveShift as shift,liveActive as active,liveAfterAttempt} from './external-live-observation-schema.mjs';
import {externalLiveViewerInsert} from './external-live-queue-schema.mjs';
import {cupStartJstDay} from '../../packages/db/src/d1/external-live-cup-start-sql.mjs';

/**
 * Migration 0118 (CR Cup scheduled discovery) on D1, over 0117's columns and
 * trigger. 0117's title helper external_live_cup_start_until stays in the
 * source unused (readiness ledger: superseded).
 *
 * request_external_live_cup_start: one atomic command that follows the source
 * function statement by statement: 'disabled', then the caller's verdict on
 * the source's argument checks ('invalid'; host_slugs and title_pattern decide
 * nothing else, so only that verdict is sent), today's schedule row ('none',
 * 'closed'), the account list ('ignored'), fresh live evidence ('live'), the
 * grant ('opened'), then the answer from the row. A web hint that is not
 * granted falls through to viewer interest inside the same transaction.
 *
 * open_external_live_cup_windows: one atomic command at the command's own
 * instant, the source's default `at` (the worker never passes one). D1 runs
 * one transaction at a time, so no listed row is held by another and the
 * source's SKIP LOCKED never skips: the native grant is the source's serial
 * answer. The granted rows are fixed once (`due`, every grant predicate) and
 * updated by key, so `granted` is the source's ROW_COUNT; the worker wrapper's
 * `open` (a window covers now, whatever the control says) is answered too.
 *
 * external_live_fast_cadence: SQLite cannot assign NEW, so 0117's BEFORE
 * UPDATE trigger is an AFTER UPDATE trigger that rewrites the same row's
 * deadline and demand in the same statement, with 0118's three-minute body.
 * Its WHEN clause is the source's plus "there is something to change", which
 * makes the rewrite idempotent: it cannot re-enter itself, with or without
 * recursive triggers. It touches neither column the archive normalization
 * writes, so their order does not matter.
 */
export const externalLiveCupStartSourceFingerprints={
 request_external_live_cup_start:'d501923c82b767fe861badf2c7ff2448',
 open_external_live_cup_windows:'f24cd8590b8c85aa28a24c1a3151e179',
 external_live_fast_cadence:'ea1287e8bb7495b8d8ee30d955161637',
};
const cmd='app_external_live_cup_start',win='app_external_live_cup_windows',q='public__external_streamer_live_state';
const schedule='public__external_live_cup_schedule',listed='public__external_live_cup_account';
const field=name=>`(SELECT ${name} FROM ${cmd} WHERE id=1)`;
const req=key=>`(SELECT json_extract(request,'$.${key}') FROM ${cmd} WHERE id=1)`;
const wfield=name=>`(SELECT ${name} FROM ${win} WHERE id=1)`;
const person=req('person'),until=field('closes_at'),today=field('today'),open=`${field('outcome')} IS NULL`;
const stale=shift(clock,'-20 minutes');
const fresh=r=>`${r}.state='live' AND ${r}.checked_at>${stale}`;
const notFresh=r=>`(${r}.state<>'live' OR ${r}.checked_at IS NULL OR ${r}.checked_at<=${stale})`;
/** GREATEST(now(),COALESCE(last_attempt_at,'-infinity')+interval '3 minutes') (0118; 0117 had two). */
const fast=row=>liveAfterAttempt(row+'last_attempt_at','+3 minutes');
const own=`q.external_streamer_id=${person} AND q.platform='youtube'`;
const joined=`${q} q JOIN app_external_live_accounts a ON a.external_streamer_id=q.external_streamer_id AND a.platform=q.platform AND a.account_key=q.account_key WHERE ${own}`;
/** The grant both functions make: the day and the window's end; event and viewer demand end with the window (larger
 * existing demand stays); an unleased row without failures is pulled to the three-minute candidate only when that
 * lands before the end. A leased or backing-off row keeps its deadline. */
const grant=(where,day,closes)=>`UPDATE ${q} SET cup_window_day=${day},cup_window_until=${closes},event_until=max(coalesce(event_until,${closes}),${closes}),wanted_until=max(wanted_until,${closes}),
 next_check_at=CASE WHEN lease_token IS NULL AND failures=0 AND ${fast('')}<${closes} THEN min(next_check_at,${fast('')}) ELSE next_check_at END WHERE ${where};`;
const canonical=v=>`length(${v})=36 AND substr(${v},9,1)='-' AND substr(${v},14,1)='-' AND substr(${v},19,1)='-' AND substr(${v},24,1)='-' AND length(replace(${v},'-',''))=32 AND ${v} NOT GLOB '*[^0-9a-f-]*'`;
const shape=`json_type(NEW.request) IS NOT 'object' OR coalesce(json_type(NEW.request,'$.valid'),'') NOT IN('true','false') OR coalesce(json_type(NEW.request,'$.viewer'),'') NOT IN('true','false')
 OR coalesce(json_type(NEW.request,'$.person'),'') NOT IN('text','null') OR (json_type(NEW.request,'$.person')='text' AND NOT (${canonical("json_extract(NEW.request,'$.person')")}))
 OR (json_extract(NEW.request,'$.valid')=1 AND json_type(NEW.request,'$.person')<>'text') OR (json_extract(NEW.request,'$.viewer')=1 AND json_extract(NEW.request,'$.valid')<>1)`;
const steps=[
 `SELECT CASE WHEN ${shape} THEN RAISE(ABORT,'invalid external live cup-start command') END;`,
 // IF NOT EXISTS(SELECT 1 FROM external_live_control WHERE enabled) THEN RETURN 'disabled'; then the argument checks.
 `UPDATE ${cmd} SET started_ms=${YOUTUBE_CLOCK_MS},today=${cupStartJstDay(clock)},outcome=CASE WHEN NOT ${active} THEN 'disabled' WHEN json_extract(request,'$.valid')<>1 THEN 'invalid' END WHERE id=NEW.id;`,
 // SELECT day,opens_at,closes_at INTO s FROM external_live_cup_schedule WHERE day=today_jst (its key).
 `UPDATE ${cmd} SET opens_at=(SELECT s.opens_at FROM ${schedule} s WHERE s.day=${cmd}.today),closes_at=(SELECT s.closes_at FROM ${schedule} s WHERE s.day=${cmd}.today) WHERE id=NEW.id AND outcome IS NULL;`,
 // IF NOT FOUND OR now()<s.opens_at THEN RETURN 'none'; IF now()>=s.closes_at THEN RETURN 'closed'.
 `UPDATE ${cmd} SET outcome=CASE WHEN opens_at IS NULL OR ${clock}<opens_at THEN 'none' WHEN ${clock}>=closes_at THEN 'closed' END WHERE id=NEW.id AND outcome IS NULL;`,
 // Only the listed accounts can hold a window.
 `UPDATE ${cmd} SET outcome='ignored' WHERE id=NEW.id AND outcome IS NULL AND NOT EXISTS(SELECT 1 FROM ${listed} c WHERE c.external_streamer_id=${person});`,
 // Already found live on fresh evidence: nothing left to discover.
 `UPDATE ${cmd} SET outcome='live' WHERE id=NEW.id AND outcome IS NULL AND EXISTS(SELECT 1 FROM ${q} q WHERE ${own} AND ${fresh('q')});`,
 // The source's defaults are now(); spelled out so they are the same instant.
 `INSERT INTO ${q}(external_streamer_id,platform,account_key,requested_at,next_check_at,wanted_until)
 SELECT a.external_streamer_id,a.platform,a.account_key,${clock},${clock},${clock} FROM app_external_live_accounts a
 WHERE a.external_streamer_id=${person} AND a.platform='youtube' AND ${open}
 ON CONFLICT(external_streamer_id,platform) DO NOTHING;`,
 // FOUND of the grant: its exact predicate, evaluated on the row it updates.
 `UPDATE ${cmd} SET eligible=EXISTS(SELECT 1 FROM ${joined} AND (q.cup_window_day IS NULL OR q.cup_window_day<${today}) AND ${notFresh('q')})
 WHERE id=NEW.id AND outcome IS NULL;`,
 grant(`external_streamer_id=${person} AND platform='youtube' AND ${field('eligible')}=1`,today,until),
 `UPDATE ${cmd} SET outcome='opened' WHERE id=NEW.id AND eligible=1;`,
 // Nothing granted now: answer from what the row holds.
 `UPDATE ${cmd} SET outcome=CASE WHEN NOT EXISTS(SELECT 1 FROM ${joined}) THEN 'ignored'
 WHEN (SELECT ${fresh('q')} FROM ${joined}) THEN 'live'
 WHEN (SELECT q.cup_window_day=${today} AND q.cup_window_until>${clock} FROM ${joined}) THEN 'opened'
 ELSE 'closed' END WHERE id=NEW.id AND outcome IS NULL;`,
 // The web hint: whatever was not granted falls through to ordinary viewer interest in the same transaction.
 externalLiveViewerInsert({when:`${req('viewer')}=1 AND ${field('outcome')}<>'opened'`,person,platform:"'youtube'"}),
];
// A window that covers now opened at most 45 minutes ago (its CHECK), on the JST day of its opening (its other CHECK):
// its day is today's or the day 45 minutes ago, so two key lookups find it, exactly as the source's predicate does.
/** external_live_accounts(e.id)'s YouTube account key (app_external_live_accounts' two branches, which exclude each
 * other), read by key: through the view, the planner would read every approved identity for the list. */
const youtubeKey=e=>`(CASE WHEN ${e}.platform='youtube' THEN coalesce(nullif(${e}.platform_channel_id,''),nullif(${e}.platform_handle,''))
 WHEN ${e}.secondary_platform='youtube' AND ${e}.secondary_platform<>${e}.platform THEN coalesce(nullif(${e}.secondary_channel_id,''),nullif(${e}.secondary_handle,'')) END)`;
const covering=`FROM ${schedule} s WHERE s.day IN(${cupStartJstDay(shift(clock,'-45 minutes'))},${cupStartJstDay(clock)}) AND s.opens_at<=${clock} AND ${clock}<s.closes_at`;
const windowSteps=[
 // IF NOT EXISTS(control) THEN RETURN 0; the window the source selects (ORDER BY opens_at LIMIT 1). `open` is the
 // wrapper's EXISTS over the schedule, whatever the control says.
 `UPDATE ${win} SET started_ms=${YOUTUBE_CLOCK_MS},granted=0,open=EXISTS(SELECT 1 ${covering}),
 day=CASE WHEN ${active} THEN (SELECT s.day ${covering} ORDER BY s.opens_at LIMIT 1) END,
 closes_at=CASE WHEN ${active} THEN (SELECT s.closes_at ${covering} ORDER BY s.opens_at LIMIT 1) END WHERE id=NEW.id;`,
 // Only rows that do not exist yet; the defaults are now(), spelled out.
 `INSERT INTO ${q}(external_streamer_id,platform,account_key,requested_at,next_check_at,wanted_until)
 SELECT e.id,'youtube',${youtubeKey('e')},${clock},${clock},${clock} FROM ${listed} c CROSS JOIN public__external_streamer e ON e.id=c.external_streamer_id
 WHERE e.review_status='approved' AND ${youtubeKey('e')} IS NOT NULL AND ${wfield('day')} IS NOT NULL AND NOT EXISTS(SELECT 1 FROM ${q} x WHERE x.external_streamer_id=c.external_streamer_id AND x.platform='youtube')
 ON CONFLICT(external_streamer_id,platform) DO NOTHING;`,
 // The rows due: every grant predicate, fixed before any of them is written. The listed accounts drive the
 // join (CROSS JOIN fixes the order), so the read is the list by key, never the whole queue or identity table.
 `UPDATE ${win} SET due=(SELECT json_group_array(q.external_streamer_id) FROM ${listed} c CROSS JOIN ${q} q ON q.external_streamer_id=c.external_streamer_id AND q.platform='youtube'
 CROSS JOIN public__external_streamer e ON e.id=c.external_streamer_id
 WHERE e.review_status='approved' AND q.account_key=${youtubeKey('e')} AND (q.cup_window_day IS NULL OR q.cup_window_day<${wfield('day')}) AND ${notFresh('q')}) WHERE id=NEW.id AND day IS NOT NULL;`,
 grant(`platform='youtube' AND external_streamer_id IN(SELECT value FROM json_each(${wfield('due')}))`,wfield('day'),wfield('closes_at')),
 // GET DIAGNOSTICS granted=ROW_COUNT.
 `UPDATE ${win} SET granted=json_array_length(due) WHERE id=NEW.id AND due IS NOT NULL;`,
];
const fence=table=>`SELECT CASE WHEN NEW.final_ms IS NULL OR NEW.final_ms<NEW.started_ms OR NEW.final_ms>=NEW.started_ms+1000 THEN RAISE(ABORT,'expired external live ${table==='cmd'?'cup-start':'cup-window'} command') END;`;
const cadenceDue=`NEW.cup_window_until IS NOT NULL AND NEW.cup_window_until>${clock} AND NEW.lease_token IS NULL AND NEW.failures=0 AND ${notFresh('NEW')}`;
export const externalLiveCupStartSchemaStatements=[
 {id:'external-live-cup-start',sql:`CREATE TABLE ${cmd}(id INTEGER PRIMARY KEY CHECK(id=1),request_id TEXT NOT NULL,request TEXT NOT NULL CHECK(json_valid(request) AND length(CAST(request AS BLOB))<=256),started_ms INTEGER,final_ms INTEGER,today TEXT,opens_at TEXT,closes_at TEXT,eligible INTEGER,outcome TEXT CHECK(outcome IS NULL OR outcome IN('opened','closed','none','live','ignored','invalid','disabled'))) STRICT`},
 {id:'external-live-cup-start-apply',sql:`CREATE TRIGGER app_external_live_cup_start_apply AFTER INSERT ON ${cmd} BEGIN ${steps.join('\n')} END`},
 {id:'external-live-cup-start-final',sql:`CREATE TRIGGER app_external_live_cup_start_final AFTER UPDATE OF final_ms ON ${cmd} BEGIN ${fence('cmd')}DELETE FROM ${cmd} WHERE id=NEW.id;END`},
 {id:'external-live-cup-windows',sql:`CREATE TABLE ${win}(id INTEGER PRIMARY KEY CHECK(id=1),request_id TEXT NOT NULL,started_ms INTEGER,final_ms INTEGER,open INTEGER,day TEXT,closes_at TEXT,due TEXT CHECK(due IS NULL OR(json_valid(due) AND length(CAST(due AS BLOB))<=65536)),granted INTEGER) STRICT`},
 {id:'external-live-cup-windows-apply',sql:`CREATE TRIGGER app_external_live_cup_windows_apply AFTER INSERT ON ${win} BEGIN ${windowSteps.join('\n')} END`},
 {id:'external-live-cup-windows-final',sql:`CREATE TRIGGER app_external_live_cup_windows_final AFTER UPDATE OF final_ms ON ${win} BEGIN ${fence('win')}DELETE FROM ${win} WHERE id=NEW.id;END`},
 {id:'external-live-fast-cadence',sql:`CREATE TRIGGER app_external_live_fast_cadence AFTER UPDATE ON ${q}
 WHEN ${cadenceDue} AND ${fast('NEW.')}<NEW.cup_window_until AND (NEW.next_check_at>${fast('NEW.')} OR NEW.wanted_until<NEW.cup_window_until) BEGIN
 UPDATE ${q} SET next_check_at=min(next_check_at,${fast('NEW.')}),wanted_until=max(wanted_until,NEW.cup_window_until)
 WHERE external_streamer_id=NEW.external_streamer_id AND platform=NEW.platform;
 END`},
];

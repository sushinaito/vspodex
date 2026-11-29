import {INGEST_CLOCK_SQL as clock} from './ingest-schema.mjs';
import {liveShift as shift} from './external-live-observation-schema.mjs';
import ports from './schema-ports.json' with {type:'json'};
const uuid=ports.defaults['gen_random_uuid()'];
const command='app_cursor_dispatch',groups='cursor_review__groups',batches='cursor_review__batches',delivery='app_cursor_delivery';
const ctx=field=>`(SELECT ${field} FROM ${command} WHERE id=1)`;
const clockMs="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const uncovered='EXISTS(SELECT 1 FROM json_each(q.live_ids) live WHERE NOT EXISTS(SELECT 1 FROM json_each(q.covered_ids) covered WHERE covered.value=live.value))';
const active="EXISTS(SELECT 1 FROM app_cursor_control WHERE id=1 AND capture_enabled=1) AND EXISTS(SELECT 1 FROM cursor_review__config WHERE id=1 AND mode='active')";
const expired=`SELECT id FROM ${batches} WHERE state IN('dispatched','running') AND lease_until<=${clock} ORDER BY lease_until,id LIMIT 4`;
const prune=`SELECT q.id FROM ${groups} q WHERE q.created_at<${shift(clock,'-7 days')} AND NOT EXISTS(SELECT 1 FROM ${batches} b WHERE b.group_id=q.id AND b.state IN('dispatched','running')) ORDER BY q.created_at,q.id LIMIT 32`;
const earlier="(prior.ready_at<c.ready_at OR(prior.ready_at=c.ready_at AND prior.id<c.id))";
// Each source loop iteration checks follow-up exhaustion before its daily-budget
// EXIT. Keep that order, including groups after the first budget-blocked group.
const slots=Array.from({length:4},(_,i)=>{
 const group=`json_extract(${ctx('candidates')},'$[${i}]')`;
 return `UPDATE ${command} SET batch_id=NULL WHERE id=1;
 UPDATE ${groups} SET blocked='followup_limit' WHERE id=${group} AND runs>=2 AND ${ctx('halted')}=0;
 UPDATE ${command} SET halted=1 WHERE id=1 AND EXISTS(SELECT 1 FROM ${groups} WHERE id=${group} AND runs<2) AND(SELECT dispatched+${ctx('sent')}>=daily_limit FROM cursor_review__config WHERE id=1);
 UPDATE ${command} SET batch_id=${uuid} WHERE id=1 AND halted=0 AND EXISTS(SELECT 1 FROM ${groups} WHERE id=${group} AND runs<2 AND blocked IS NULL);
 INSERT INTO ${batches}(id,group_id,stream_ids,live_ids,created_at,lease_until) SELECT ${ctx('batch_id')},id,stream_ids,live_ids,${clock},${shift(clock,'+30 minutes')} FROM ${groups} WHERE id=${group} AND ${ctx('batch_id')} IS NOT NULL;
 INSERT INTO ${delivery}(batch_id,url,api_key,payload) SELECT b.id,c.url,c.api_key,json_object('protocol','tsukimi-cursor-batch/v1','batch_id',b.id,'stream_ids',json(b.stream_ids)) FROM ${batches} b,cursor_review__config c WHERE b.id=${ctx('batch_id')} AND c.id=1;
 UPDATE ${batches} SET request_id=(SELECT CAST(-id AS TEXT) FROM ${delivery} WHERE batch_id=${ctx('batch_id')}) WHERE id=${ctx('batch_id')};
 UPDATE ${groups} SET runs=runs+1 WHERE id=${group} AND ${ctx('batch_id')} IS NOT NULL;
 UPDATE ${command} SET sent=sent+1 WHERE id=1 AND batch_id IS NOT NULL;`;
}).join('\n');
export const cursorDispatchSchemaStatements=[
 {id:'cursor-expiry-index',sql:`CREATE INDEX app_cursor_batch_expiry ON ${batches}(lease_until,id) WHERE state IN('dispatched','running')`},
 {id:'cursor-retention-index',sql:`CREATE INDEX app_cursor_group_retention ON ${groups}(created_at,id)`},
 {id:'cursor-delivery',sql:`CREATE TABLE ${delivery}(
 id INTEGER PRIMARY KEY AUTOINCREMENT,batch_id TEXT NOT NULL UNIQUE REFERENCES ${batches}(id) ON DELETE CASCADE,
 url TEXT NOT NULL CHECK(length(CAST(url AS BLOB))<=4096),api_key TEXT NOT NULL CHECK(length(CAST(api_key AS BLOB)) BETWEEN 11 AND 8192),
 payload TEXT NOT NULL CHECK(json_valid(payload) AND length(CAST(payload AS BLOB))<=4096),
 state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN('queued','attempted','observed','cancelled')),
 attempt_id TEXT,attempted_at TEXT,observed_at TEXT,http_status INTEGER CHECK(http_status BETWEEN 100 AND 599)
 ) STRICT`},
 // Initialize AUTOINCREMENT during schema setup; otherwise SQLite creates its
 // sequence row on the first conditional dispatch INSERT even when it is idle.
 {id:'cursor-delivery-sequence',sql:"INSERT INTO sqlite_sequence(name,seq)VALUES('app_cursor_delivery',0)"},
 {id:'cursor-delivery-pending-index',sql:`CREATE INDEX app_cursor_delivery_pending ON ${delivery}(id) WHERE state='queued'`},
 {id:'cursor-dispatch-candidates',sql:`CREATE VIEW app_cursor_dispatch_candidates AS SELECT q.id,q.runs,q.ready_at FROM ${groups} q
 WHERE q.blocked IS NULL AND ${uncovered} AND q.created_at>${shift(clock,'-24 hours')}
 AND EXISTS(SELECT 1 FROM json_each(q.live_ids) live CROSS JOIN public__stream s ON s.id=live.value WHERE s.status='live' AND s.is_hidden=0)
 AND NOT EXISTS(SELECT 1 FROM ${batches} b WHERE b.group_id=q.id AND b.state IN('dispatched','running'))
 AND(q.ready_at<=${clock} OR NOT EXISTS(SELECT 1 FROM json_each(q.stream_ids) expected CROSS JOIN public__stream s ON s.id=expected.value WHERE s.status='scheduled' AND s.is_hidden=0)) ORDER BY q.ready_at,q.id LIMIT 4`},
 {id:'cursor-dispatch-work',sql:`CREATE VIEW app_cursor_dispatch_work AS SELECT 1 present FROM cursor_review__config cfg WHERE id=1 AND ${active} AND(
 cfg.budget_day<>substr(${clock},1,10) OR EXISTS(${expired}) OR EXISTS(${prune}) OR
 EXISTS(SELECT 1 FROM app_cursor_dispatch_candidates c WHERE cfg.dispatched<cfg.daily_limit OR(c.runs>=2 AND NOT EXISTS(SELECT 1 FROM app_cursor_dispatch_candidates prior WHERE prior.runs<2 AND ${earlier}))))`},
 {id:'cursor-delivery-ready',sql:`CREATE VIEW app_cursor_delivery_ready AS SELECT d.id FROM ${delivery} d JOIN ${batches} b ON b.id=d.batch_id WHERE ${active} AND d.state='queued' AND b.state='dispatched' AND b.lease_until>${shift(clock,'+5 seconds')} ORDER BY d.id LIMIT 4`},
 {id:'cursor-dispatch-command',sql:`CREATE TABLE ${command}(id INTEGER PRIMARY KEY CHECK(id=1),started_ms INTEGER NOT NULL,sent INTEGER NOT NULL DEFAULT 0,expired INTEGER NOT NULL DEFAULT 0,expired_ids TEXT,candidates TEXT,batch_id TEXT,halted INTEGER NOT NULL DEFAULT 0) STRICT`},
 {id:'cursor-dispatch-apply',sql:`CREATE TRIGGER app_cursor_dispatch_apply AFTER INSERT ON ${command} BEGIN
 UPDATE ${command} SET expired_ids=(SELECT json_group_array(id) FROM(${expired})) WHERE id=1;
 UPDATE ${batches} SET state='failed',finished_at=${clock} WHERE id IN(SELECT value FROM json_each(${ctx('expired_ids')}));
 UPDATE ${groups} SET blocked='lease_expired' WHERE id IN(SELECT group_id FROM ${batches} WHERE id IN(SELECT value FROM json_each(${ctx('expired_ids')})));
 UPDATE ${delivery} SET state='cancelled' WHERE state='queued' AND batch_id IN(SELECT value FROM json_each(${ctx('expired_ids')}));
 UPDATE ${command} SET expired=json_array_length(expired_ids) WHERE id=1;
 UPDATE cursor_review__config SET budget_day=substr(${clock},1,10),dispatched=0 WHERE id=1 AND budget_day<>substr(${clock},1,10);
 UPDATE ${command} SET candidates=(SELECT json_group_array(id) FROM app_cursor_dispatch_candidates) WHERE id=1;
 ${slots}
 UPDATE cursor_review__config SET dispatched=dispatched+${ctx('sent')} WHERE id=1 AND ${ctx('sent')}>0;
 DELETE FROM ${groups} WHERE id IN(${prune});
 END`},
 {id:'cursor-dispatch-final-fence',sql:`CREATE TRIGGER app_cursor_dispatch_final BEFORE DELETE ON ${command} WHEN ${clockMs}>=OLD.started_ms+5000 BEGIN SELECT RAISE(ABORT,'Cursor dispatch deadline expired');END`},
];

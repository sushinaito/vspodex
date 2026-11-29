export const youtubeModeSourceFingerprints={set_youtube_status_mode:'abcb005de33c3ddb2a7706c6106c7d56'};
const table='app_youtube_mode_command';
const req=k=>`json_extract(request,'$.${k}')`,value=k=>`(SELECT ${req(k)} FROM ${table})`;
const stamp=`strftime('%Y-%m-%dT%H:%M:%f',now_ms/1000.0,'unixepoch')||'000Z'`;
const savedStamp=`(SELECT ${stamp} FROM ${table})`;
const paused=req('paused'),mode=req('mode'),drained=req('drained'),lo=req('calendar.lo');
const fresh=`(SELECT fresh FROM ${table})=1`;

export const youtubeModeSchemaStatements=[
  {id:'youtube-mode-command',sql:`CREATE TABLE ${table}(id INTEGER PRIMARY KEY CHECK(id=1),
    request TEXT NOT NULL CHECK(json_valid(request) AND length(CAST(request AS BLOB))<=2048),
    now_ms INTEGER NOT NULL,fresh INTEGER NOT NULL DEFAULT 0,result INTEGER,final_ms INTEGER) STRICT`},
  {id:'youtube-mode-apply',sql:`CREATE TRIGGER app_youtube_mode_apply AFTER INSERT ON ${table} BEGIN
    SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM ${table} q JOIN public__youtube_status_control c ON c.id=1
      WHERE c.generation=${req('generation')} AND ${mode} IN ('legacy','fast','fallback','maintenance') AND ${paused} IN (0,1))
      THEN RAISE(ABORT,'invalid mode transition') END;
    SELECT CASE WHEN EXISTS(SELECT 1 FROM ${table} WHERE now_ms<${lo} OR now_ms>=${req('calendar.hi')})
      THEN RAISE(ABORT,'expired YouTube mode calendar') END;
    SELECT CASE WHEN EXISTS(SELECT 1 FROM ${table} q JOIN public__youtube_status_control c ON c.id=1
      WHERE c.strict_since IS NOT NULL AND ${mode}='legacy') THEN RAISE(ABORT,'legacy rollback forbidden after activation') END;
    SELECT CASE WHEN EXISTS(SELECT 1 FROM ${table} q JOIN public__youtube_status_control c ON c.id=1
      WHERE (${mode}<>c.mode OR (c.dispatch_paused=1 AND ${paused}=0)) AND ${drained}=0 AND NOT (${mode}='maintenance' AND ${paused}=1))
      THEN RAISE(ABORT,'producer drain must be verified before opening a generation') END;
    SELECT CASE WHEN EXISTS(SELECT 1 FROM ${table} q JOIN public__youtube_status_control c ON c.id=1
      WHERE c.mode='maintenance' AND ${mode} IN ('fast','fallback') AND (c.reconciled_generation IS NOT c.generation
        OR c.reconciled_at<(strftime('%Y-%m-%dT%H:%M:%f',(now_ms-600000)/1000.0,'unixepoch')||'000Z')))
      THEN RAISE(ABORT,'maintenance recovery requires a completed finite reconciliation') END;
    UPDATE ${table} SET fresh=EXISTS(SELECT 1 FROM public__youtube_status_control c WHERE c.id=1 AND c.strict_since IS NULL) AND ${mode}<>'legacy';
    SELECT CASE WHEN EXISTS(SELECT 1 FROM ${table} q JOIN public__youtube_status_control c ON c.id=1 WHERE q.fresh=1 AND
      (c.dispatch_paused=0 OR c.dispatch_paused_at IS NULL
        OR c.dispatch_paused_at>(strftime('%Y-%m-%dT%H:%M:%f',(${lo}-35000)/1000.0,'unixepoch')||'000Z')
        OR now_ms<${lo}+120000 OR now_ms>${lo}+600000 OR ${drained}=0))
      THEN RAISE(ABORT,'strict cutover requires a drained fresh Pacific day after reset overlap') END;
    SELECT CASE WHEN ${fresh} AND (SELECT count(*) FROM (SELECT 1 FROM public__stream
      WHERE platform='youtube' AND status='live' AND actual_start_at IS NOT NULL LIMIT 1001))>1000
      THEN RAISE(ABORT,'activation evidence initialization exceeds bound') END;
    UPDATE public__stream SET youtube_evidence=1 WHERE ${fresh} AND platform='youtube' AND status='live'
      AND actual_start_at IS NOT NULL AND actual_end_at IS NULL AND youtube_evidence=0;
    UPDATE public__youtube_status_control SET mode=${value('mode')},generation=generation+1,
      entered_at=CASE WHEN mode<>${value('mode')} THEN ${savedStamp} ELSE entered_at END,
      strict_since=CASE WHEN ${fresh} THEN ${value('calendar.day')} ELSE strict_since END,
      dispatch_paused=${value('paused')},dispatch_paused_at=CASE WHEN ${value('paused')}=1 AND dispatch_paused=0 THEN ${savedStamp}
        WHEN ${value('paused')}=1 THEN dispatch_paused_at ELSE NULL END WHERE id=1;
    UPDATE ${table} SET result=(SELECT generation FROM public__youtube_status_control WHERE id=1);
    DELETE FROM public__youtube_admission_day WHERE usage_date<date(${value('calendar.day')},'-90 days');
  END`},
  {id:'youtube-mode-finish',sql:`CREATE TRIGGER app_youtube_mode_finish AFTER UPDATE OF final_ms ON ${table} BEGIN
    SELECT CASE WHEN NEW.final_ms IS NULL OR NEW.final_ms<NEW.now_ms OR NEW.final_ms>=NEW.now_ms+5000
      THEN RAISE(ABORT,'expired YouTube mode command') END;
    DELETE FROM ${table} WHERE id=NEW.id;
  END`},
];

/** Explicit port of the pinned 0097 wire and 0103 admission functions. No SQL translator. */
export const youtubeAdmissionSourceFingerprints={
  youtube_charge_dates:'62636cb2dc24d6e09b39db316f37a07c',
  admit_youtube_request:'a237d589f00607cac8356e3aa045471f',
  youtube_dispatch_receipt:'ec8df995c9adefc6d1ca28c7a67e9673',
  youtube_status_receipt:'5115f23c7c5a6b5e8eec80950d6db558',
};
export const YOUTUBE_CLOCK_MS="CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const req=k=>`json_extract(request,'$.${k}')`;
const s=k=>`json_extract(state,'$.${k}')`;
const status=`${req('lane')}='status'`;
const comments=`${req('lane')}='comments'`,background=`${req('lane')}='background'`;
const backgroundCeiling=`min(50980,CAST(${req('dailyLimit')}*95/100 AS INTEGER)-6020)`;
const strict=`${s('kind')}='strict'`;
const bool=x=>`json(CASE WHEN ${x} THEN 'true' ELSE 'false' END)`;
const dates=`CASE WHEN ${s('now')}<${req('calendar.lo')}+120000 THEN json_array(${req('calendar.previous')},${req('calendar.day')}) WHEN ${s('now')}>=${req('calendar.hi')}-120000 THEN json_array(${req('calendar.day')},${req('calendar.next')}) ELSE json_array(${req('calendar.day')}) END`;
const exhausted=alias=>`((${req('bucket')}='search' AND ${alias}.search+${s('attempts')}>100) OR
  (${req('bucket')}='ordinary' AND (${alias}.ordinary+${alias}.status+${s('attempts')}>min(57000,CAST(${req('dailyLimit')}*95/100 AS INTEGER))
    OR (NOT (${status}) AND ${alias}.ordinary+${s('attempts')}>${backgroundCeiling})
    OR (${background} AND ${alias}.ordinary-${alias}.comments+${s('attempts')}>${backgroundCeiling}-300)
    OR (${comments} AND ${alias}.comments+${s('attempts')}>300)
    OR (${status} AND ${alias}.status+${s('attempts')}>6020))))`;
const dispatch=`json_array(${bool(`${s('kind')}='legacy'`)},${s('now')},${s('deadline')},${req('calendar.day')},json(CASE WHEN ${s('kind')}='legacy' THEN '[]' ELSE ${s('dates')} END))`;
const owners=`(SELECT coalesce(json_group_array(owner),'[]') FROM (SELECT DISTINCT json_extract(value,'$[1]') AS owner FROM json_each(${s('work')}) ORDER BY owner))`;
const compactWork=`(WITH owner_index AS MATERIALIZED (SELECT CAST(key AS INTEGER) AS ordinal,value AS owner FROM json_each(${owners}))
  SELECT coalesce(json_group_array(json_array(video,owner_index,video_state)),'[]') FROM (
    SELECT json_extract(w.value,'$[0]') AS video,o.ordinal AS owner_index,json_extract(w.value,'$[2]') AS video_state
    FROM json_each(${s('work')}) w JOIN owner_index o ON o.owner=json_extract(w.value,'$[1]') ORDER BY CAST(w.key AS INTEGER)))`;
const dayStep=n=>`
  INSERT INTO public__youtube_admission_day(usage_date)
    SELECT json_extract(state,'$.dates[${n}]') FROM app_youtube_admission WHERE ${strict} AND json_extract(state,'$.dates[${n}]') IS NOT NULL
    ON CONFLICT DO NOTHING;
  DELETE FROM public__youtube_admission_day WHERE changes()>0 AND usage_date<(
    SELECT date(json_extract(state,'$.dates[${n}]'),'-90 days') FROM app_youtube_admission);
  UPDATE app_youtube_admission SET state=json_set(state,'$.kind','denied') WHERE ${strict}
    AND EXISTS(SELECT 1 FROM public__youtube_admission_day u WHERE u.usage_date=json_extract(state,'$.dates[${n}]') AND ${exhausted('u')});`;
export const youtubeAdmissionSchemaStatements=[
  {id:'youtube-admission-command',sql:`CREATE TABLE app_youtube_admission (
    id INTEGER PRIMARY KEY CHECK(id=1),
    request TEXT NOT NULL CHECK(json_valid(request) AND length(CAST(request AS BLOB))<=2048),
    state TEXT CHECK(state IS NULL OR (json_valid(state) AND length(CAST(state AS BLOB))<=16384)),
    wire TEXT CHECK(wire IS NULL OR (json_valid(wire) AND length(CAST(wire AS BLOB))<=8192)),
    final_ms INTEGER
  ) STRICT`},
  {id:'youtube-admission-apply',sql:`CREATE TRIGGER app_youtube_admission_apply AFTER INSERT ON app_youtube_admission BEGIN
    UPDATE app_youtube_admission SET state=(SELECT json_object('now',${YOUTUBE_CLOCK_MS},'kind',
      CASE WHEN c.dispatch_paused THEN CASE WHEN ${status} THEN 'idle' ELSE 'denied' END
        WHEN ${status} AND ${req('reconcile')} AND c.mode<>'maintenance' THEN 'denied'
        WHEN ${status} AND (c.mode='legacy' OR (c.mode='maintenance' AND NOT ${req('reconcile')})) THEN 'idle'
        WHEN c.strict_since IS NULL AND c.mode='legacy' AND ${background} THEN 'legacy'
        WHEN c.strict_since IS NOT NULL THEN 'strict' ELSE 'denied' END,
      'mode',c.mode,'generation',c.generation,'enteredAt',c.entered_at,'paused',${bool('c.dispatch_paused')},
      'strictSince',c.strict_since,'work',json('[]'),'attempts',1,'overflow',json('false'))
      FROM public__youtube_status_control c WHERE c.id=1);
    UPDATE app_youtube_admission SET state=json_set(state,'$.frame',CAST(${s('now')}/30000 AS INTEGER),
      '$.deadline',CASE WHEN ${status} THEN CAST(${s('now')}/30000 AS INTEGER)*30000+10000 ELSE min(${s('now')}+5000,${req('calendar.hi')}) END,
      '$.dates',json(${dates}),
      '$.windowLo',CASE WHEN ${s('now')}<${req('calendar.lo')}+120000 THEN ${req('calendar.lo')} WHEN ${s('now')}>=${req('calendar.hi')}-120000 THEN ${req('calendar.hi')}-120000 ELSE ${req('calendar.lo')}+120000 END,
      '$.windowHi',CASE WHEN ${s('now')}<${req('calendar.lo')}+120000 THEN ${req('calendar.lo')}+120000 WHEN ${s('now')}>=${req('calendar.hi')}-120000 THEN ${req('calendar.hi')} ELSE ${req('calendar.hi')}-120000 END)
      WHERE state IS NOT NULL;
    UPDATE app_youtube_admission SET state=json_set(state,'$.kind','denied') WHERE ${s('kind')} IN ('legacy','strict') AND (
      ${s('now')}<${req('calendar.lo')} OR ${s('now')}>=${req('calendar.hi')}
      OR (${status} AND (${req('expectedFrame')} IS NOT ${s('frame')})));
    UPDATE app_youtube_admission SET state=json_set(state,'$.kind','idle') WHERE ${strict} AND ${status}
      AND ${s('mode')}='fallback' AND ${s('frame')}%10<>0;
    UPDATE app_youtube_admission SET state=json_set(state,'$.kind','denied') WHERE ${strict} AND ${status}
      AND (${s('now')}>=${s('frame')}*30000+1000 OR NOT EXISTS(SELECT 1 FROM public__youtube_status_frame f WHERE f.id=1 AND f.last_frame<${s('frame')}));
    UPDATE app_youtube_admission SET state=json_set(state,'$.probe',json((
      SELECT coalesce(json_group_array(json_array(video,owner,status)),'[]') FROM (
        SELECT st.platform_video_id AS video,l.platform_channel_id AS owner,CASE WHEN st.status='live' THEN 1 ELSE 0 END AS status
        FROM public__stream st JOIN public__channel c ON c.id=st.channel_id
        JOIN public__channel_platform_link l ON l.channel_id=c.id AND l.platform='youtube'
        WHERE st.platform='youtube' AND st.status IN ('scheduled','live') AND st.is_hidden=0
          AND c.is_active=1 AND c.review_status='approved'
          AND length(st.platform_video_id)=11 AND st.platform_video_id NOT GLOB '*[^A-Za-z0-9_-]*'
          AND length(l.platform_channel_id)=24 AND substr(l.platform_channel_id,1,2)='UC' AND l.platform_channel_id NOT GLOB '*[^A-Za-z0-9_-]*'
        ORDER BY st.platform_video_id<=(SELECT cursor_video FROM public__youtube_status_frame WHERE id=1),st.platform_video_id LIMIT 101
      )))) WHERE ${strict} AND ${status};
    UPDATE app_youtube_admission SET state=json_set(state,'$.work',json((SELECT coalesce(json_group_array(json(value)),'[]') FROM json_each(${s('probe')}) WHERE CAST(key AS INTEGER)<100)),
      '$.overflow',${bool(`json_array_length(${s('probe')})>100`)},'$.attempts',CAST((min(100,json_array_length(${s('probe')}))+49)/50 AS INTEGER))
      WHERE ${strict} AND ${status};
    UPDATE app_youtube_admission SET state=json_remove(state,'$.probe') WHERE ${strict} AND ${status};
    UPDATE app_youtube_admission SET state=json_set(state,'$.kind','denied') WHERE ${strict}
      AND (${req('calendar.day')}<${s('strictSince')} OR json_extract(state,'$.dates[0]')<${s('strictSince')});
    ${dayStep(0)}
    ${dayStep(1)}
    UPDATE public__youtube_admission_day SET
      ordinary=ordinary+(SELECT CASE WHEN ${req('bucket')}='ordinary' AND NOT (${status}) THEN ${s('attempts')} ELSE 0 END FROM app_youtube_admission),
      comments=comments+(SELECT CASE WHEN ${comments} THEN ${s('attempts')} ELSE 0 END FROM app_youtube_admission),
      status=status+(SELECT CASE WHEN ${status} THEN ${s('attempts')} ELSE 0 END FROM app_youtube_admission),
      search=search+(SELECT CASE WHEN ${req('bucket')}='search' THEN ${s('attempts')} ELSE 0 END FROM app_youtube_admission),
      last_key_suffix=(SELECT ${req('keySuffix')} FROM app_youtube_admission),
      updated_at=(SELECT strftime('%Y-%m-%dT%H:%M:%f',${s('now')}/1000.0,'unixepoch')||'000Z' FROM app_youtube_admission)
      WHERE usage_date IN (SELECT d.value FROM app_youtube_admission a,json_each(a.state,'$.dates') d WHERE ${strict});
    UPDATE public__youtube_status_frame SET last_frame=(SELECT ${s('frame')} FROM app_youtube_admission),
      cursor_video=(SELECT CASE WHEN ${s('overflow')} THEN json_extract(state,'$.work[99][0]') ELSE '' END FROM app_youtube_admission),
      reconcile_generation=(SELECT CASE WHEN ${req('reconcile')} THEN ${s('generation')} END FROM app_youtube_admission)
      WHERE id=1 AND EXISTS(SELECT 1 FROM app_youtube_admission WHERE ${strict} AND ${status});
    UPDATE app_youtube_admission SET wire=CASE WHEN ${s('kind')}='denied' OR state IS NULL THEN NULL
      WHEN NOT (${status}) THEN ${dispatch}
      WHEN ${s('kind')}='idle' THEN json_array(${s('mode')},${s('generation')},NULL,NULL,${s('enteredAt')},CASE WHEN ${s('paused')} THEN json('true') END,NULL,json('[]'),json('[]'))
      ELSE json_array(${s('mode')},${s('generation')},${s('frame')},${bool(s('overflow'))},NULL,NULL,
        CASE WHEN ${s('attempts')}>0 THEN ${dispatch} END,json(${owners}),json(${compactWork})) END;
  END`},
  {id:'youtube-admission-finish',sql:`CREATE TRIGGER app_youtube_admission_finish AFTER UPDATE OF final_ms ON app_youtube_admission BEGIN
    SELECT CASE WHEN json_extract(NEW.state,'$.kind') IN ('legacy','strict') AND (
      NEW.final_ms IS NULL OR NEW.final_ms<json_extract(NEW.state,'$.now') OR NEW.final_ms>=json_extract(NEW.state,'$.deadline')
      OR (json_extract(NEW.state,'$.kind')='strict' AND (NEW.final_ms<json_extract(NEW.state,'$.windowLo') OR NEW.final_ms>=json_extract(NEW.state,'$.windowHi'))))
      THEN RAISE(ABORT,'expired YouTube admission window') END;
    DELETE FROM app_youtube_admission WHERE id=NEW.id;
  END`},
];

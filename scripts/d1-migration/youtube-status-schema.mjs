import {YOUTUBE_CLOCK_MS} from './youtube-admission-schema.mjs';
export const youtubeStatusSourceFingerprints={
  apply_youtube_status:'f14d842a78cb4bdf8c37821d5090d2c1',
  complete_youtube_status_reconcile:'87ac4894f2667a2917d7900eb29b06b7',
};
const cmd='app_youtube_status_write',items='app_youtube_status_item';
const i=k=>`json_extract(NEW.item,'$.${k}')`;
const evidence=`CASE WHEN ${i('end')} IS NULL THEN 1 ELSE 2 END`;
const next=`CASE WHEN ${i('end')} IS NULL THEN 'live' ELSE 'ended' END`;
const unhide=`(st.is_hidden=1 AND st.hidden_reason='youtube_no_show' AND (${i('end')} IS NULL OR ${i('archive')}=1))`;
const stamp=`(SELECT strftime('%Y-%m-%dT%H:%M:%f',now_ms/1000.0,'unixepoch')||'000Z' FROM ${cmd} WHERE id=1)`;
const previous=k=>`json_extract(previous,'$.${k}')`;
// 0107 withdrawal: `withdrawn` (an object) selects the branch over any other field.
const w=k=>`json_extract(NEW.item,'$.withdrawn.${k}')`;
const withdrawn=`(json_type(NEW.item,'$.withdrawn') IS 'object')`;
// Canonical UTC text compares in time order. An absence ends at the first
// omission, no earlier than the stored start and no later than this commit.
const absentEnd=`min(${stamp},max(${w('end')},coalesce(actual_start_at,${w('end')})))`;
export const youtubeStatusSchemaStatements=[
  {id:'youtube-status-command',sql:`CREATE TABLE ${cmd} (
    id INTEGER PRIMARY KEY CHECK(id=1),request TEXT NOT NULL CHECK(json_valid(request) AND length(CAST(request AS BLOB))<=65536),
    now_ms INTEGER NOT NULL DEFAULT (${YOUTUBE_CLOCK_MS}),active INTEGER NOT NULL DEFAULT 0 CHECK(active IN (0,1)),
    changed INTEGER NOT NULL DEFAULT 0 CHECK(changed BETWEEN 0 AND 100),final_ms INTEGER
  ) STRICT`},
  {id:'youtube-status-items',sql:`CREATE TABLE ${items} (
    ordinal INTEGER PRIMARY KEY CHECK(ordinal BETWEEN 0 AND 99),
    item TEXT NOT NULL CHECK(json_valid(item) AND length(CAST(item AS BLOB))<=8192),
    previous TEXT CHECK(previous IS NULL OR (json_valid(previous) AND length(CAST(previous AS BLOB))<=1024))
  ) STRICT`},
  {id:'youtube-status-item-apply',sql:`CREATE TRIGGER app_youtube_status_item_apply AFTER INSERT ON ${items} BEGIN
    UPDATE ${items} SET previous=(SELECT json_object('id',st.id,'before',st.status,'after',${next},'unhide',coalesce(${unhide},0),
      'changed',st.status<>${next} OR coalesce(${unhide},0))
      FROM public__stream st JOIN public__channel c ON c.id=st.channel_id
      JOIN public__channel_platform_link l ON l.channel_id=c.id AND l.platform='youtube'
      WHERE st.platform='youtube' AND st.platform_video_id=${i('video')} AND l.platform_channel_id=${i('channel')}
        AND c.is_active=1 AND c.review_status='approved' AND st.youtube_evidence<${evidence}
        AND (st.is_hidden=0 OR ${unhide}) AND ${i('start')} IS NOT NULL AND (${i('end')} IS NULL OR ${i('end')}>=${i('start')}))
      WHERE ordinal=NEW.ordinal AND NOT ${withdrawn};
    UPDATE ${items} SET previous=(SELECT json_object('id',st.id,'before',st.status,'after','ended','changed',1)
      FROM public__stream st JOIN public__channel c ON c.id=st.channel_id
      JOIN public__channel_platform_link l ON l.channel_id=c.id AND l.platform='youtube'
      WHERE st.platform='youtube' AND st.platform_video_id=${i('video')} AND l.platform_channel_id=${i('channel')}
        AND c.is_active=1 AND c.review_status='approved' AND st.is_hidden=0 AND st.youtube_evidence<2 AND ${w('end')} IS NOT NULL
        AND ((${w('reason')}='ended' AND st.status IN ('scheduled','live') AND ${w('start')} IS NOT NULL AND ${w('end')}>=${w('start')})
          OR (${w('reason')}='absent' AND st.status='live' AND ${w('start')} IS NULL
            AND (st.actual_start_at IS NULL OR st.actual_start_at<=${stamp}))))
      WHERE ordinal=NEW.ordinal AND ${withdrawn};
    UPDATE public__stream SET status=${next},actual_start_at=${i('start')},actual_end_at=${i('end')},
      youtube_evidence=${evidence},has_archive=has_archive OR (${i('end')} IS NOT NULL AND ${i('archive')}=1),
      is_hidden=CASE WHEN (SELECT ${previous('unhide')} FROM ${items} WHERE ordinal=NEW.ordinal) THEN 0 ELSE is_hidden END,
      hidden_reason=CASE WHEN (SELECT ${previous('unhide')} FROM ${items} WHERE ordinal=NEW.ordinal) THEN NULL ELSE hidden_reason END,
      updated_at=${stamp}
      WHERE id=(SELECT ${previous('id')} FROM ${items} WHERE ordinal=NEW.ordinal) AND NOT ${withdrawn};
    UPDATE public__stream SET status='ended',
      actual_start_at=CASE WHEN ${w('reason')}='ended' THEN ${w('start')} ELSE actual_start_at END,
      actual_end_at=CASE WHEN ${w('reason')}='ended' THEN ${w('end')} ELSE ${absentEnd} END,
      youtube_evidence=CASE WHEN ${w('reason')}='ended' THEN 2 ELSE youtube_evidence END,
      concurrent_viewers=NULL,is_hidden=1,hidden_reason='upstream_gone',updated_at=${stamp}
      WHERE id=(SELECT ${previous('id')} FROM ${items} WHERE ordinal=NEW.ordinal) AND ${withdrawn};
    INSERT INTO public__stream_status_history(stream_id,from_status,to_status,transitioned_at)
      SELECT ${previous('id')},${previous('before')},${previous('after')},${stamp} FROM ${items}
      WHERE ordinal=NEW.ordinal AND previous IS NOT NULL AND ${previous('before')}<>${previous('after')};
    INSERT INTO public__notification_outbox(stream_id,kind,created_at)
      SELECT ${previous('id')},'live',${stamp} FROM ${items}
      WHERE ordinal=NEW.ordinal AND previous IS NOT NULL AND ${previous('before')}<>${previous('after')}
        AND ${previous('after')}='live' AND ${i('start')}<=${stamp}
        AND ${i('start')}>=(SELECT strftime('%Y-%m-%dT%H:%M:%f',(now_ms-1800000)/1000.0,'unixepoch')||'000Z' FROM ${cmd} WHERE id=1)
      ON CONFLICT DO NOTHING;
  END`},
  {id:'youtube-status-apply',sql:`CREATE TRIGGER app_youtube_status_apply AFTER INSERT ON ${cmd} BEGIN
    SELECT CASE WHEN json_extract(NEW.request,'$.kind')='apply' AND NOT EXISTS(SELECT 1 FROM public__youtube_status_control WHERE id=1)
      THEN RAISE(ABORT,'missing YouTube status control') END;
    UPDATE ${cmd} SET active=coalesce((SELECT CASE WHEN json_extract(request,'$.kind')='complete' THEN c.mode='maintenance' ELSE c.mode<>'legacy' END
      AND c.dispatch_paused=0 AND c.generation=json_extract(request,'$.generation') FROM public__youtube_status_control c WHERE c.id=1),0);
    SELECT CASE WHEN json_extract(NEW.request,'$.kind')='complete' AND (SELECT active FROM ${cmd})
      AND NOT EXISTS(SELECT 1 FROM public__youtube_status_frame WHERE id=1) THEN RAISE(ABORT,'missing YouTube status frame') END;
    UPDATE ${cmd} SET active=0 WHERE json_extract(request,'$.kind')='complete' AND active=1 AND (
      json_extract(request,'$.frame') IS NULL OR now_ms>=json_extract(request,'$.frame')*30000+10000
      OR NOT EXISTS(SELECT 1 FROM public__youtube_status_frame f WHERE f.id=1 AND f.last_frame=json_extract(request,'$.frame')
        AND f.reconcile_generation=json_extract(request,'$.generation')));
    SELECT CASE WHEN json_extract(NEW.request,'$.kind')='apply' AND (SELECT active FROM ${cmd}) AND (
      json_extract(NEW.request,'$.frame') IS NULL OR NEW.now_ms<json_extract(NEW.request,'$.frame')*30000
      OR NEW.now_ms>=json_extract(NEW.request,'$.frame')*30000+10000) THEN RAISE(ABORT,'expired YouTube status frame') END;
    INSERT INTO ${items}(ordinal,item) SELECT CAST(key AS INTEGER),value FROM json_each(NEW.request,'$.items')
      WHERE json_extract(NEW.request,'$.kind')='apply' AND (SELECT active FROM ${cmd})
      ORDER BY json_extract(value,'$.video'),CAST(key AS INTEGER);
    UPDATE public__youtube_status_control SET reconciled_generation=json_extract(NEW.request,'$.generation'),reconciled_at=${stamp}
      WHERE id=1 AND json_extract(NEW.request,'$.kind')='complete' AND (SELECT active FROM ${cmd});
    UPDATE ${cmd} SET changed=CASE WHEN json_extract(request,'$.kind')='complete' THEN active
      ELSE coalesce((SELECT sum(${previous('changed')}) FROM ${items}),0) END;
  END`},
  {id:'youtube-status-finish',sql:`CREATE TRIGGER app_youtube_status_finish AFTER UPDATE OF final_ms ON ${cmd} BEGIN
    SELECT CASE WHEN NEW.active AND (NEW.final_ms IS NULL OR NEW.final_ms<NEW.now_ms OR NEW.final_ms>=json_extract(NEW.request,'$.frame')*30000+10000)
      THEN RAISE(ABORT,'expired YouTube status commit') END;
    DELETE FROM ${items};
    DELETE FROM ${cmd} WHERE id=NEW.id;
  END`},
];

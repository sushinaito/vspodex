import {YOUTUBE_CLOCK_MS} from './youtube-admission-schema.mjs';
export const youtubeFeatureSourceFingerprints={
  "reserve_external_refresh": "70b2e39762aa1d5b46a65c9241377cb6",
  "claim_watch_youtube_status_feature": "9389517f449f8305630302a6d7b7ce57",
  "claim_watch_youtube_status_v2": "b473d0054a2aa77b586f449841800059",
  "claim_watch_youtube_video_status_feature": "a9755c39693c6559e3c00bc03b17db86",
  "claim_watch_youtube_video_status_v2": "a151fb11bc8dc3d60f4018365df39943",
  "reserve_youtube_comments_feature": "abebfe647f936e5c2867b9f8f8f17757",
  "reserve_youtube_comments_v2": "8bec754dbee27ed2c75a853972c93204",
  "reserve_reverse_collaborator": "e1d76add3fb597c57363a06694a93349",
  "reserve_reverse_collaborator_feature": "06dfbae886b9de771ba3d3971948871e",
  "reserve_reverse_collaborator_v2": "23c02e10bf3926f122d560cf8ad2fc1a"
};
const table='app_youtube_feature';
const req=k=>`json_extract(request,'$.${k}')`,s=k=>`json_extract(state,'$.${k}')`;
const kind=req('kind'),watch=`${kind} IN ('host','video')`,http=`${kind} IN ('comments','host','video','reverse')`;
const active=`${s('active')}=1 AND ${req('valid')}=1`,accepted=`${s('accepted')}=1`,day=s('day'),stamp=s('stamp');
const used=`(SELECT CASE WHEN c.strict_since IS NOT NULL AND ${day}>=c.strict_since THEN coalesce((SELECT ordinary+status FROM public__youtube_admission_day WHERE usage_date=${day}),0)
  ELSE coalesce((SELECT sum(units_used) FROM public__youtube_quota_usage WHERE usage_date=${day}),0) END FROM public__youtube_status_control c WHERE c.id=1)`;
const platform=`CASE WHEN ${watch} THEN 'youtube' ELSE ${req('platform')} END`;
const units=`CASE WHEN ${watch} THEN 1 ELSE ${req('units')} END`;
const viewerLimit=`CASE WHEN ${platform}='youtube' THEN 500 ELSE 48 END`;
const totalRefreshAllowed=`CASE WHEN ${platform}='youtube' THEN NOT EXISTS(SELECT 1 FROM public__youtube_live_refresh_budget b WHERE b.id=1
    AND (b.usage_date>${day} OR (b.usage_date=${day} AND b.units_reserved+${units}>5000)))
  ELSE EXISTS(SELECT 1 FROM public__external_live_control c WHERE c.id=1 AND c.enabled=1
    AND (c.twitch_day<${day} OR (c.twitch_day=${day} AND c.twitch_requests+${units}<=512))) END`;
const refreshAllowed=`(${totalRefreshAllowed}) AND (${s('viewer')}=0 OR NOT EXISTS(SELECT 1 FROM public__external_refresh_viewer_budget b
  WHERE b.platform=${platform} AND (b.usage_date>${day} OR (b.usage_date=${day} AND b.units_reserved+${units}>${viewerLimit}))))`;
const owner=`CASE WHEN x.platform='youtube' THEN x.platform_channel_id WHEN x.secondary_platform='youtube' THEN x.secondary_channel_id END`;
// 0116: a pending mention inherits the account's approval; a rejected one is
// hidden on the watch page, so it must not make its guest eligible for a check.
const hostAssociation=`SELECT sc.external_streamer_id FROM public__stream_collaborator sc JOIN public__stream h ON h.id=sc.stream_id
  JOIN public__channel c ON c.id=h.channel_id WHERE h.id=${req('host')} AND sc.review_status<>'rejected'
    AND h.status='live' AND h.is_hidden=0 AND c.is_active=1 AND c.review_status='approved'`;
// Select host relationships once, then use the existing external-stream owner
// index. The video branch uses the existing platform/video unique lookup. A
// combined OR predicate caused repeated relationship scans of unrelated videos.
// Pin the existing owner index: without statistics SQLite chose status/expiry
// and scanned every scheduled video again for each collaborator.
const eligibleWork=`es.platform='youtube' AND es.expires_at>${stamp} AND x.review_status='approved'
    AND length(es.platform_video_id)=11 AND es.platform_video_id NOT GLOB '*[^A-Za-z0-9_-]*'
    AND length(${owner})=24 AND substr(${owner},1,2)='UC' AND ${owner} NOT GLOB '*[^A-Za-z0-9_-]*'
    AND NOT EXISTS(SELECT 1 FROM public__stream dup WHERE dup.platform=es.platform AND dup.platform_video_id=es.platform_video_id)`;
const workJson=rows=>`(SELECT coalesce(json_group_array(json_object('id',esid,'video_id',video,'channel_id',owner,'checked_at',${stamp})),'[]') FROM (${rows}))`;
const hostWork=workJson(`WITH hosts AS MATERIALIZED (SELECT DISTINCT external_streamer_id AS id FROM (${hostAssociation}))
  SELECT es.id AS esid,es.platform_video_id AS video,${owner} AS owner
  FROM hosts CROSS JOIN public__external_stream es INDEXED BY public__external_stream_streamer_idx ON es.external_streamer_id=hosts.id
    JOIN public__external_streamer x ON x.id=es.external_streamer_id
  WHERE ${eligibleWork} AND es.status='scheduled'
    AND (es.watch_status_checked_at IS NULL OR es.watch_status_checked_at<=(strftime('%Y-%m-%dT%H:%M:%f',${stamp},'-2 minutes')||'000Z'))
  ORDER BY es.watch_status_checked_at ASC NULLS FIRST,es.id LIMIT 24`);
const videoWork=workJson(`SELECT es.id AS esid,es.platform_video_id AS video,${owner} AS owner
  FROM public__external_stream es JOIN public__external_streamer x ON x.id=es.external_streamer_id
  WHERE ${eligibleWork} AND es.platform_video_id=${req('video')} AND es.status IN ('scheduled','live')
    AND (es.watch_status_checked_at IS NULL OR es.watch_status_checked_at<=(strftime('%Y-%m-%dT%H:%M:%f',${stamp},'-20 minutes')||'000Z'))
  ORDER BY es.id LIMIT 1`);
const work=`CASE WHEN ${kind}='host' THEN ${hostWork} ELSE ${videoWork} END`;
const permit=`(SELECT json_object('legacy',json(CASE WHEN json_extract(a.state,'$.kind')='legacy' THEN 'true' ELSE 'false' END),
  'bucket',json_extract(a.request,'$.bucket'),'keySuffix',json_extract(a.request,'$.keySuffix'),'attempts',json_extract(a.state,'$.attempts'),
  'serverNowMs',json_extract(a.state,'$.now'),'expiresAtMs',json_extract(a.state,'$.deadline'),'day',json_extract(a.request,'$.calendar.day'),
  'chargedDays',json(CASE WHEN json_extract(a.state,'$.kind')='legacy' THEN '[]' ELSE json_extract(a.state,'$.dates') END),
  'mode',json_extract(a.state,'$.mode'),'generation',json_extract(a.state,'$.generation')) FROM app_youtube_admission a WHERE a.id=1)`;
export const youtubeFeatureSchemaStatements=[
  {id:'youtube-feature-command',sql:`CREATE TABLE ${table}(id INTEGER PRIMARY KEY CHECK(id=1),
    request TEXT NOT NULL CHECK(json_valid(request) AND length(CAST(request AS BLOB))<=2048),
    state TEXT CHECK(state IS NULL OR (json_valid(state) AND length(CAST(state AS BLOB))<=16384)),
    wire TEXT CHECK(wire IS NULL OR (json_valid(wire) AND length(CAST(wire AS BLOB))<=16384)),final_ms INTEGER) STRICT`},
  {id:'youtube-feature-apply',sql:`CREATE TRIGGER app_youtube_feature_apply AFTER INSERT ON ${table} BEGIN
    UPDATE ${table} SET state=json_object('now',${YOUTUBE_CLOCK_MS},'stamp',strftime('%Y-%m-%dT%H:%M:%f',${YOUTUBE_CLOCK_MS}/1000.0,'unixepoch')||'000Z',
      'day',CASE WHEN ${kind}='refresh' AND ${req('platform')}='twitch' THEN strftime('%Y-%m-%d',${YOUTUBE_CLOCK_MS}/1000.0,'unixepoch') ELSE ${req('calendar.day')} END,
      'active',${kind} IN ('lookup','refresh') OR EXISTS(SELECT 1 FROM public__youtube_status_control WHERE id=1 AND dispatch_paused=0),
      'accepted',0,'eligible',0,'viewer',coalesce(${req('viewer')},0),'work',json('[]'));
    SELECT CASE WHEN EXISTS(SELECT 1 FROM ${table} WHERE ${active} AND NOT (${kind}='refresh' AND ${req('platform')}='twitch')
      AND (${s('now')}<${req('calendar.lo')} OR ${s('now')}>=${req('calendar.hi')})) THEN RAISE(ABORT,'expired YouTube feature calendar') END;
    UPDATE ${table} SET state=json_set(state,'$.eligible',1) WHERE ${active} AND ${kind}='comments' AND (
      EXISTS(SELECT 1 FROM public__stream st JOIN public__channel c ON c.id=st.channel_id WHERE st.platform='youtube' AND st.platform_video_id=${req('video')}
        AND st.is_hidden=0 AND c.is_active=1 AND c.review_status='approved')
      OR EXISTS(SELECT 1 FROM public__clip_video cv JOIN public__clip_channel cc ON cc.id=cv.clip_channel_id
        WHERE cv.platform='youtube' AND cc.platform='youtube' AND cv.platform_video_id=${req('video')} AND cv.status='visible' AND cc.review_status='approved'));
    INSERT INTO public__youtube_comments_budget(id,usage_date,units_reserved) SELECT 1,${day},0 FROM ${table} WHERE ${s('eligible')}=1 AND ${kind}='comments' ON CONFLICT DO NOTHING;
    UPDATE ${table} SET state=json_set(state,'$.accepted',1) WHERE ${kind}='comments' AND ${s('eligible')}=1
      AND EXISTS(SELECT 1 FROM public__youtube_comments_budget b WHERE b.id=1 AND (b.usage_date<${day} OR (b.usage_date=${day} AND b.units_reserved<300)))
      AND (EXISTS(SELECT 1 FROM public__youtube_status_control WHERE id=1 AND strict_since IS NOT NULL) OR ${used}+1<${req('limit')}*0.75);

    INSERT INTO public__watch_youtube_status_budget(id,usage_date,units_reserved) SELECT 1,${day},0 FROM ${table} WHERE ${active} AND ${watch} ON CONFLICT DO NOTHING;
    INSERT INTO public__external_refresh_viewer_budget(platform,usage_date,units_reserved) SELECT 'youtube',${day},0 FROM ${table} WHERE ${active} AND ${watch} ON CONFLICT DO NOTHING;
    UPDATE ${table} SET state=json_set(state,'$.work',json(${work})) WHERE ${active} AND ${watch};
    UPDATE public__external_stream SET watch_status_checked_at=(SELECT ${stamp} FROM ${table}) WHERE id IN(
      SELECT json_extract(w.value,'$.id') FROM ${table} a,json_each(a.state,'$.work') w);
    UPDATE ${table} SET state=json_set(state,'$.viewer',CASE WHEN ${kind}='host' THEN 0 ELSE NOT EXISTS(
      SELECT 1 FROM public__stream_collaborator sc JOIN public__stream h ON h.id=sc.stream_id JOIN public__channel c ON c.id=h.channel_id
      JOIN public__external_stream es ON es.external_streamer_id=sc.external_streamer_id
      WHERE es.id IN(SELECT json_extract(w.value,'$.id') FROM json_each(state,'$.work') w)
        AND sc.review_status<>'rejected' AND h.status='live' AND h.is_hidden=0 AND c.is_active=1 AND c.review_status='approved') END)
      WHERE ${active} AND ${watch};
    UPDATE ${table} SET state=json_set(state,'$.accepted',1) WHERE ${active} AND ${watch} AND json_array_length(state,'$.work')>0
      AND ${used}+1<=${req('limit')}*0.90
      AND EXISTS(SELECT 1 FROM public__watch_youtube_status_budget b WHERE b.id=1 AND (b.usage_date<${day} OR (b.usage_date=${day} AND b.units_reserved<1500)))
      AND ${refreshAllowed};
    UPDATE ${table} SET state=json_set(state,'$.accepted',1) WHERE ${active} AND ${kind}='refresh' AND ${refreshAllowed};
    UPDATE ${table} SET state=json_set(state,'$.accepted',1) WHERE ${active} AND ${kind} IN ('lookup','reverse')
      AND (${kind}='lookup' OR ${used}+1<${req('limit')}*0.75)
      AND EXISTS(SELECT 1 FROM public__reverse_collaborator_budget b WHERE b.id=1 AND (b.usage_date<${day} OR (b.usage_date=${day}
        AND CASE WHEN ${kind}='lookup' THEN b.lookups<20 WHEN ${req('reverseKind')}='search' THEN b.searches<20 ELSE b.ordinary<60 END)));

    UPDATE public__youtube_comments_budget SET units_reserved=CASE WHEN usage_date<(SELECT ${day} FROM ${table}) THEN 1 ELSE units_reserved+1 END,
      usage_date=(SELECT ${day} FROM ${table}) WHERE id=1 AND EXISTS(SELECT 1 FROM ${table} WHERE ${accepted} AND ${kind}='comments');
    UPDATE public__watch_youtube_status_budget SET units_reserved=CASE WHEN usage_date<(SELECT ${day} FROM ${table}) THEN 1 ELSE units_reserved+1 END,
      usage_date=(SELECT ${day} FROM ${table}),updated_at=(SELECT ${stamp} FROM ${table}) WHERE id=1 AND EXISTS(SELECT 1 FROM ${table} WHERE ${accepted} AND ${watch});
    INSERT INTO public__external_refresh_viewer_budget(platform,usage_date,units_reserved)
      SELECT ${platform},${day},${units} FROM ${table} WHERE ${accepted} AND (${watch} OR ${kind}='refresh') AND ${s('viewer')}=1
      ON CONFLICT(platform) DO UPDATE SET usage_date=excluded.usage_date,units_reserved=CASE WHEN usage_date<excluded.usage_date THEN excluded.units_reserved ELSE units_reserved+excluded.units_reserved END;
    INSERT INTO public__youtube_live_refresh_budget(id,usage_date,units_reserved,updated_at)
      SELECT 1,${day},${units},${stamp} FROM ${table} WHERE ${accepted} AND (${watch} OR ${kind}='refresh') AND ${platform}='youtube'
      ON CONFLICT(id) DO UPDATE SET usage_date=excluded.usage_date,units_reserved=CASE WHEN usage_date<excluded.usage_date THEN excluded.units_reserved ELSE units_reserved+excluded.units_reserved END,updated_at=excluded.updated_at;
    UPDATE public__external_live_control SET twitch_requests=CASE WHEN twitch_day<(SELECT ${day} FROM ${table}) THEN (SELECT ${units} FROM ${table}) ELSE twitch_requests+(SELECT ${units} FROM ${table}) END,
      twitch_day=(SELECT ${day} FROM ${table}) WHERE id=1 AND EXISTS(SELECT 1 FROM ${table} WHERE ${accepted} AND ${kind}='refresh' AND ${platform}='twitch');
    UPDATE public__reverse_collaborator_budget SET
      lookups=CASE WHEN usage_date<(SELECT ${day} FROM ${table}) THEN 0 ELSE lookups END+(SELECT CASE WHEN ${kind}='lookup' THEN 1 ELSE 0 END FROM ${table}),
      searches=CASE WHEN usage_date<(SELECT ${day} FROM ${table}) THEN 0 ELSE searches END+(SELECT CASE WHEN ${kind}='reverse' AND ${req('reverseKind')}='search' THEN 1 ELSE 0 END FROM ${table}),
      ordinary=CASE WHEN usage_date<(SELECT ${day} FROM ${table}) THEN 0 ELSE ordinary END+(SELECT CASE WHEN ${kind}='reverse' AND ${req('reverseKind')}='ordinary' THEN 1 ELSE 0 END FROM ${table}),
      usage_date=(SELECT ${day} FROM ${table}) WHERE id=1 AND EXISTS(SELECT 1 FROM ${table} WHERE ${accepted} AND ${kind} IN ('lookup','reverse'));
    INSERT INTO public__youtube_quota_usage(usage_date,api_key_suffix,units_used,calls_count,updated_at)
      SELECT ${day},${req('key')},1,1,${stamp} FROM ${table} WHERE ${accepted} AND ${http}
        AND (${kind}<>'reverse' OR ${req('reverseKind')}='ordinary')
        AND EXISTS(SELECT 1 FROM public__youtube_status_control WHERE id=1 AND strict_since IS NULL)
      ON CONFLICT(usage_date,api_key_suffix) DO UPDATE SET units_used=units_used+1,calls_count=calls_count+1,updated_at=excluded.updated_at;
    INSERT INTO app_youtube_admission(id,request) SELECT 1,json_object('bucket',CASE WHEN ${kind}='reverse' AND ${req('reverseKind')}='search' THEN 'search' ELSE 'ordinary' END,
      'lane',CASE WHEN ${kind}='comments' AND EXISTS(SELECT 1 FROM public__youtube_status_control WHERE id=1 AND strict_since IS NOT NULL) THEN 'comments' ELSE 'background' END,'keySuffix',${req('key')},'dailyLimit',${req('limit')},'expectedFrame',NULL,'reconcile',json('false'),'calendar',json(${req('calendar')}))
      FROM ${table} WHERE ${accepted} AND ${http};
    SELECT CASE WHEN EXISTS(SELECT 1 FROM ${table} WHERE ${accepted} AND ${http}) AND (SELECT wire FROM app_youtube_admission WHERE id=1) IS NULL
      THEN RAISE(ABORT,'app_youtube_feature_shared_denied') END;
    UPDATE ${table} SET wire=CASE WHEN ${kind} IN ('lookup','refresh') THEN CASE WHEN ${accepted} THEN 'true' ELSE 'false' END
      WHEN ${s('active')}=0 THEN NULL
      WHEN ${kind}='comments' THEN CASE WHEN ${accepted} THEN json_object('state','ok','permit',json(${permit})) ELSE json_object('state',CASE WHEN ${s('eligible')} THEN 'limited' ELSE 'unavailable' END) END
      WHEN NOT (${accepted}) THEN NULL WHEN ${kind}='reverse' THEN ${permit} ELSE json_object('permit',json(${permit}),'work',json(${s('work')})) END;
  END`},
  {id:'youtube-feature-finish',sql:`CREATE TRIGGER app_youtube_feature_finish AFTER UPDATE OF final_ms ON ${table} BEGIN
    SELECT CASE WHEN NEW.final_ms IS NULL OR NEW.final_ms<json_extract(NEW.state,'$.now')
      OR NEW.final_ms>=json_extract(NEW.state,'$.now')+1000 THEN RAISE(ABORT,'expired YouTube feature command') END;
    UPDATE app_youtube_admission SET final_ms=NEW.final_ms WHERE id=1;
    DELETE FROM ${table} WHERE id=NEW.id;
  END`},
];

import {postgresDiscoveryTextCtes,postgresPartyNameCtes} from './discovery-text-sql.mjs';
import {jsonbCanonicalBytes} from './jsonb-sql.mjs';
import {DISCOVERY_TEXT_PROFILE} from './discovery-text-profile.mjs';
const micros=v=>`(unixepoch(substr(${v},1,19))*1000000+CAST(substr(${v},21,6) AS INTEGER))`;
const stamp=v=>`CASE WHEN ${v} IS NULL THEN NULL ELSE substr(${v},1,19)||CASE WHEN substr(${v},21,6)='000000' THEN '' ELSE '.'||rtrim(substr(${v},21,6),'0') END||'+00:00' END`;
const text=(sources,prefix,mode='mentions')=>postgresDiscoveryTextCtes(sources,{prefix,mode});
const suspected=v=>`EXISTS(SELECT 1 FROM json_each((SELECT request FROM input),'$.suspects') WHERE value=${v})`;
const rejected=v=>`EXISTS(SELECT 1 FROM public__stream_collaborator r WHERE r.stream_id=(SELECT json_extract(request,'$.stream_id') FROM input) AND r.external_streamer_id=${v} AND r.review_status='rejected')`;
const identity=(e,limit=64)=>`json_object('id',${e}.id,'name',substr(coalesce(${e}.display_name,${e}.raw_name),1,${limit}),'youtube',CASE WHEN ${e}.platform='youtube' THEN substr(${e}.platform_channel_id,1,64) WHEN ${e}.secondary_platform='youtube' THEN substr(${e}.secondary_channel_id,1,64) END)`;
const profile=`(SELECT count(*)=1 AND max(id)='${DISCOVERY_TEXT_PROFILE.id}' FROM app_discovery_text_profile)`;
// The optional owner is supplied only by trusted batch-reviewer composition.
// Check it in initial selection and again at the final statement's DB clock.
const authorized=`(json_extract((SELECT request FROM input),'$.batch_id') IS NULL OR EXISTS(
 SELECT 1 FROM cursor_review__batches b WHERE b.id=json_extract((SELECT request FROM input),'$.batch_id')
 AND b.owner_id=json_extract((SELECT request FROM input),'$.owner_id') AND b.state='running'
 AND ${micros('b.lease_until')}>CAST(unixepoch('subsec') * 1000 AS INTEGER)*1000
 AND EXISTS(SELECT 1 FROM json_each(b.stream_ids) WHERE value=json_extract((SELECT request FROM input),'$.stream_id'))))`;

/** Original source predicates and projections, in one read snapshot. Text is
 * bounded and matched inside SQL; only selected descriptions produce excerpts.
 */
export const discoverySelectSql=`WITH RECURSIVE input AS MATERIALIZED(SELECT json(?) request),
 clock AS MATERIALIZED(SELECT CAST(unixepoch('subsec') * 1000 AS INTEGER) ms),
 host AS MATERIALIZED(SELECT s.id,s.channel_id,s.platform_video_id,s.title,s.status,s.scheduled_start_at,s.actual_start_at,s.actual_end_at,s.updated_at,r.host_revision,${micros('coalesce(s.actual_start_at,s.scheduled_start_at)')} anchor,
 (SELECT coalesce(json_group_array(value),'[]') FROM(SELECT value FROM json_each(c.aliases) WHERE length(value) BETWEEN 2 AND 40 ORDER BY CAST(key AS INTEGER) LIMIT 8)) aliases
 FROM public__stream s JOIN public__channel c ON c.id=s.channel_id JOIN app_correction_revision r ON r.stream_id=s.id
 WHERE s.id=(SELECT json_extract(request,'$.stream_id') FROM input) AND ${authorized} AND s.is_hidden=0 AND c.is_active=1 AND c.review_status='approved'
 AND(json_extract((SELECT request FROM input),'$.peer_id') IS NULL OR json_array_length((SELECT request FROM input),'$.suspects')=1) AND s.status IN('live','scheduled','ended') AND ${micros('coalesce(s.actual_start_at,s.scheduled_start_at)')} BETWEEN(SELECT ms*1000-86400000000 FROM clock)AND(SELECT ms*1000+86400000000 FROM clock)),
 peer_base AS MATERIALIZED(SELECT row_number()OVER(ORDER BY p.id) gid,p.id,p.channel_id,substr(p.platform_video_id,1,64) video_id,substr(p.title,1,256) title,
 substr(p.title,1,5001) source_title,p.platform,p.actual_start_at,p.actual_end_at,p.status,length(p.title)>256 title_truncated,p.title_observed_at,p.updated_at,${micros('coalesce(p.actual_start_at,p.scheduled_start_at)')} anchor,h.aliases,
 EXISTS(SELECT 1 FROM public__stream_collaborator sc WHERE sc.stream_id=h.id AND sc.matched_channel_id=p.channel_id AND sc.review_status='approved') known
 FROM public__stream p JOIN public__channel c ON c.id=p.channel_id CROSS JOIN host h
 WHERE p.id<>h.id AND p.channel_id<>h.channel_id AND p.is_hidden=0 AND c.is_active=1 AND c.review_status='approved'
 AND(json_extract((SELECT request FROM input),'$.peer_id') IS NULL OR p.id=json_extract((SELECT request FROM input),'$.peer_id'))
 AND ${micros('coalesce(p.actual_start_at,p.scheduled_start_at)')} BETWEEN h.anchor-10800000000 AND h.anchor+10800000000),
 name_base AS MATERIALIZED(SELECT row_number()OVER(ORDER BY sc.id) gid,p.id peer_id,sc.external_streamer_id,sc.id binding_id,sc.raw_name,p.video_id,p.title,p.updated_at,p.platform,p.actual_start_at,p.actual_end_at,p.status,p.title_truncated,p.title_observed_at,
 (SELECT json_group_array(value) FROM(SELECT sc.raw_name value UNION ALL SELECT value FROM json_each(e.aliases))) aliases
 FROM peer_base p JOIN public__stream_collaborator sc ON sc.stream_id=p.id JOIN public__external_streamer e ON e.id=sc.external_streamer_id
 WHERE sc.review_status='approved' AND e.review_status='approved'),
 recent_base AS MATERIALIZED(SELECT row_number()OVER(ORDER BY es.id) gid,es.id,es.external_streamer_id,es.platform,substr(es.platform_video_id,1,64) video_id,
 substr(es.title,1,5001) title,substr(coalesce(es.description,''),1,5001) description,coalesce(es.actual_start_at,es.scheduled_start_at) start_at,es.actual_end_at,es.status,es.last_polled_at,
 CASE WHEN es.actual_start_at IS NOT NULL THEN 'actual' ELSE 'scheduled' END start_kind,h.aliases,${identity('e')} identity,
 CASE WHEN e.platform='youtube' THEN substr(e.platform_channel_id,1,64) ELSE substr(e.secondary_channel_id,1,64) END channel_id,${suspected('e.id')} known
 FROM public__external_stream es JOIN public__external_streamer e ON e.id=es.external_streamer_id CROSS JOIN host h
 WHERE json_extract((SELECT request FROM input),'$.peer_id') IS NULL AND e.review_status='approved' AND es.platform IN('youtube','twitch') AND ${micros('es.last_polled_at')}>(SELECT ms*1000-172800000000 FROM clock)
 AND NOT ${rejected('e.id')} AND ${micros('coalesce(es.actual_start_at,es.scheduled_start_at)')} BETWEEN h.anchor-21600000000 AND h.anchor+21600000000
 AND coalesce(${micros('es.actual_end_at')},${micros('coalesce(es.actual_start_at,es.scheduled_start_at)')}+21600000000)>=h.anchor-1800000000
 AND ${micros('coalesce(es.actual_start_at,es.scheduled_start_at)')}<=coalesce(${micros('h.actual_end_at')},h.anchor+21600000000)+1800000000),
 scan_rows AS MATERIALIZED(SELECT row_number()OVER() id,q.* FROM(
 SELECT 'peer' kind,p.id ref_id,p.source_title value,p.aliases FROM peer_base p WHERE NOT p.known
 UNION ALL SELECT 'name',CAST(gid AS TEXT),title,aliases FROM name_base
 UNION ALL SELECT 'title',id,title,aliases FROM recent_base WHERE NOT known
 UNION ALL SELECT 'description',id,description,aliases FROM recent_base WHERE NOT known AND description<>''
 )q),
 ${text('SELECT id,value,aliases,0 left_clipped,0 right_clipped FROM scan_rows','match')},
 matched_text AS MATERIALIZED(SELECT s.kind,s.ref_id FROM scan_rows s JOIN match_result m ON m.id=s.id WHERE m.mentioned),
 peers AS MATERIALIZED(SELECT b.* FROM peer_base b WHERE known OR EXISTS(SELECT 1 FROM matched_text m WHERE m.kind='peer' AND m.ref_id=b.id) ORDER BY anchor DESC LIMIT 7),
 evidence AS MATERIALIZED(SELECT DISTINCT external_streamer_id,json_object('videoId',video_id,'title',title,'observedAt',${stamp('updated_at')},
 'streamId',peer_id,'platform',platform,'rawName',substr(raw_name,1,40),'titleObservedAt',${stamp('title_observed_at')},'_bindingId',binding_id,
 'titleTruncated',json(CASE WHEN title_truncated THEN 'true' ELSE 'false' END),'start',${stamp('actual_start_at')},'end',${stamp('actual_end_at')},'status',status) item
 FROM name_base n WHERE EXISTS(SELECT 1 FROM peers p WHERE p.id=n.peer_id) AND EXISTS(SELECT 1 FROM matched_text m WHERE m.kind='name' AND m.ref_id=CAST(n.gid AS TEXT))),
 ranked_evidence AS(SELECT *,row_number()OVER(PARTITION BY external_streamer_id ORDER BY ${['end','start','title','status','rawName','videoId','platform','streamId','observedAt','titleTruncated','titleObservedAt'].map(k=>`json_extract(item,'$.${k}') COLLATE BINARY`).join(',')}) ordinal FROM evidence),
 peer_names AS MATERIALIZED(SELECT external_streamer_id,json_group_array(json(item)) evidence FROM(SELECT external_streamer_id,item FROM ranked_evidence ORDER BY external_streamer_id,ordinal) GROUP BY external_streamer_id),
 selected AS MATERIALIZED(SELECT b.*,coalesce(pn.evidence,'[]') peer FROM recent_base b LEFT JOIN peer_names pn ON pn.external_streamer_id=b.external_streamer_id
 WHERE known OR pn.external_streamer_id IS NOT NULL OR EXISTS(SELECT 1 FROM matched_text m WHERE m.kind IN('title','description') AND m.ref_id=b.id) ORDER BY last_polled_at DESC,b.id LIMIT 11),
 recent AS(SELECT json_object('identity',json(s.identity),'platform',s.platform,'peer',json(s.peer),'video',json_object('id',s.video_id,'channelId',s.channel_id,'title',coalesce(substr(s.title,1,256),''),'description',s.description,'start',${stamp('s.start_at')},'startKind',s.start_kind,'end',${stamp('s.actual_end_at')},'status',s.status,'observedAt',${stamp('s.last_polled_at')},'public',json('true'))) item
 FROM selected s ORDER BY s.last_polled_at DESC,s.id),
 requested AS(SELECT json_set(${identity('e')},'$.peer',json(coalesce(pn.evidence,'[]'))) item FROM public__external_streamer e LEFT JOIN peer_names pn ON pn.external_streamer_id=e.id
 WHERE e.review_status='approved' AND (${suspected('e.id')} OR pn.external_streamer_id IS NOT NULL) AND(json_extract((SELECT request FROM input),'$.peer_id') IS NULL OR ${suspected('e.id')}) AND NOT ${rejected('e.id')} ORDER BY ${suspected('e.id')} DESC,e.id LIMIT 2),
 payload AS MATERIALIZED(SELECT json_object('host',json_object('id',h.id,'videoId',substr(h.platform_video_id,1,64),'title',substr(h.title,1,256),'revision',h.host_revision,'aliases',json(h.aliases),'start',${stamp('coalesce(h.actual_start_at,h.scheduled_start_at)')},'end',${stamp('h.actual_end_at')},'status',h.status,'startKind',CASE WHEN h.actual_start_at IS NOT NULL THEN 'actual' ELSE 'scheduled' END,'observedAt',${stamp('h.updated_at')}),
 'candidates',json((SELECT coalesce(json_group_array(json(item)),'[]') FROM recent)),'suspects',json((SELECT coalesce(json_group_array(json(item)),'[]') FROM requested)),
 'truncated',json(CASE WHEN(SELECT count(*) FROM selected)>=11 OR(SELECT count(*) FROM peers)>=7 THEN 'true' ELSE 'false' END),
 '_hostChannel',h.channel_id,'_pair',json(CASE WHEN json_extract((SELECT request FROM input),'$.peer_id') IS NULL THEN 'false' ELSE 'true' END),
 'observedAt',${stamp("(strftime('%Y-%m-%dT%H:%M:%f',(SELECT ms FROM clock)/1000.0,'unixepoch')||'000Z')")}) value FROM host h)
 INSERT INTO app_discovery_snapshot(id,value) SELECT 1,coalesce((SELECT value FROM payload),'null')`;

// Materialize only returned peer scopes before the normalization graph. Every
// mapping on each such peer participates, including mappings omitted from the
// two-identity public result; their names never leave the private snapshot.
export const discoveryScopeSql=`WITH snapshot AS MATERIALIZED(SELECT value FROM app_discovery_snapshot WHERE id=1),
 peer_ids AS MATERIALIZED(SELECT DISTINCT json_extract(p.value,'$.streamId') id FROM snapshot s,json_each(s.value,'$.suspects') o,json_each(o.value,'$.peer') p
 UNION SELECT DISTINCT json_extract(p.value,'$.streamId') FROM snapshot s,json_each(s.value,'$.candidates') o,json_each(o.value,'$.peer') p),
 bindings AS MATERIALIZED(SELECT sc.id,sc.stream_id,sc.raw_name,CASE WHEN e.id IS NOT NULL THEN 'external:'||e.id ELSE 'channel:'||c.id END identity_key
 FROM peer_ids p JOIN public__stream_collaborator sc ON sc.stream_id=p.id
 LEFT JOIN public__external_streamer e ON e.id=sc.external_streamer_id AND e.review_status='approved'
 LEFT JOIN public__channel c ON c.id=sc.matched_channel_id AND c.review_status='approved'
 WHERE sc.review_status='approved' AND(e.id IS NOT NULL OR c.id IS NOT NULL)),
 values_to_add AS(SELECT json_object('_titles',json((SELECT coalesce(json_group_array(json_object('id',p.id,'title',p.title,'hash',p.title_observed_hash)),'[]') FROM peer_ids ids JOIN public__stream p ON p.id=ids.id)),
 '_bindings',json((SELECT coalesce(json_group_array(json_object('id',id,'streamId',stream_id,'identityKey',identity_key,'rawName',raw_name)),'[]') FROM bindings))) value)
 UPDATE app_discovery_snapshot SET value=CASE WHEN json_type(value)='null' THEN value ELSE json_patch(value,(SELECT value FROM values_to_add)) END WHERE id=1`;

// Separate SQL preparation of each normalization graph avoids SQLite expanding
// a nested graph until it exhausts the Worker isolate. The snapshot is private
// and all phases are in one atomic batch, including its final deletion.
export const discoveryNamesSql=`WITH RECURSIVE snapshot AS MATERIALIZED(SELECT value FROM app_discovery_snapshot WHERE id=1),
 bindings AS MATERIALIZED(SELECT CAST(j.key AS INTEGER)+1 id,j.value item FROM snapshot s,json_each(s.value,'$._bindings') j),
 ${postgresPartyNameCtes("SELECT id,json_extract(item,'$.rawName') value FROM bindings UNION ALL SELECT -CAST(j.key AS INTEGER)-1,j.value FROM snapshot s,json_each(s.value,'$.host.aliases') j",{prefix:'party_name'})},
 keys AS(SELECT json_object('bindings',json((SELECT coalesce(json_group_array(json_object('id',json_extract(b.item,'$.id'),'value',n.value)),'[]') FROM bindings b JOIN party_name_result n ON n.id=b.id)),
 'host',json((SELECT coalesce(json_group_array(value),'[]') FROM(SELECT value FROM party_name_result WHERE id<0 ORDER BY id DESC)))) value)
 UPDATE app_discovery_snapshot SET value=json_set(value,'$._keys',json((SELECT value FROM keys))) WHERE id=1`;

export const discoveryReadSql=`WITH RECURSIVE input AS MATERIALIZED(SELECT json(?) request),snapshot AS MATERIALIZED(SELECT value FROM app_discovery_snapshot WHERE id=1),
 bindings AS MATERIALIZED(SELECT json_extract(b.value,'$.id') id,json_extract(b.value,'$.streamId') stream_id,json_extract(b.value,'$.rawName') raw_name,json_extract(b.value,'$.identityKey') identity_key,json_extract(k.value,'$.value') name_key
 FROM snapshot s,json_each(s.value,'$._bindings') b JOIN json_each(s.value,'$._keys.bindings') k ON json_extract(k.value,'$.id')=json_extract(b.value,'$.id')),
 peers AS MATERIALIZED(SELECT 'suspect' kind,CAST(o.key AS INTEGER) owner,CAST(p.key AS INTEGER) ordinal,p.value item FROM snapshot s,json_each(s.value,'$.suspects') o,json_each(o.value,'$.peer') p
 UNION ALL SELECT 'candidate',CAST(o.key AS INTEGER),CAST(p.key AS INTEGER),p.value FROM snapshot s,json_each(s.value,'$.candidates') o,json_each(o.value,'$.peer') p),
 patched_peers AS MATERIALIZED(SELECT kind,owner,ordinal,json_remove(json_set(p.item,
 '$.identityUnambiguous',json(CASE WHEN length(b.raw_name)<=40 AND NOT EXISTS(SELECT 1 FROM bindings c WHERE c.stream_id=b.stream_id AND c.name_key=b.name_key AND c.identity_key<>b.identity_key) THEN 'true' ELSE 'false' END),
 '$.sameSession',json(CASE WHEN EXISTS(SELECT 1 FROM snapshot snap JOIN public__stream host ON host.id=json_extract(snap.value,'$.host.id') JOIN public__stream peer ON peer.id=b.stream_id
 JOIN public__stream_event_stream hm ON hm.stream_id=host.id JOIN public__stream_event_stream pm ON pm.event_id=hm.event_id AND pm.stream_id=peer.id
 WHERE(SELECT count(DISTINCT es.channel_id) FROM public__stream_event_stream em JOIN public__stream es ON es.id=em.stream_id WHERE em.event_id=hm.event_id) BETWEEN 2 AND 6
 AND NOT EXISTS(SELECT 1 FROM public__stream_event_stream em JOIN public__stream es ON es.id=em.stream_id WHERE em.event_id=hm.event_id AND es.id NOT IN(host.id,peer.id) AND es.channel_id IN(host.channel_id,peer.channel_id))) THEN 'true' ELSE 'false' END),
 '$.hostAliasUnambiguous',json((SELECT coalesce(json_group_array(json(flag)),'[]') FROM(SELECT CASE WHEN EXISTS(SELECT 1 FROM bindings c WHERE c.stream_id=b.stream_id AND c.identity_key<>'channel:'||json_extract(s.value,'$._hostChannel') AND c.name_key=h.value) THEN 'false' ELSE 'true' END flag FROM snapshot s,json_each(s.value,'$._keys.host') h ORDER BY CAST(h.key AS INTEGER))))),'$._bindingId') item
 FROM peers p JOIN bindings b ON b.id=json_extract(p.item,'$._bindingId') AND b.stream_id=json_extract(p.item,'$.streamId')),
 distinct_peers AS MATERIALIZED(SELECT DISTINCT kind,owner,item FROM patched_peers),
 ranked_peers AS(SELECT *,row_number()OVER(PARTITION BY kind,owner ORDER BY ${['end','start','title','status','rawName','videoId','platform','streamId','observedAt','sameSession','titleTruncated','titleObservedAt','identityUnambiguous','hostAliasUnambiguous'].map(k=>`json_extract(item,'$.${k}') COLLATE BINARY`).join(',')}) ordinal FROM distinct_peers),
 peer_lists AS MATERIALIZED(SELECT kind,owner,json_group_array(json(item)) value FROM(SELECT * FROM ranked_peers WHERE ordinal<=2 ORDER BY kind,owner,ordinal) GROUP BY kind,owner),
 selected AS MATERIALIZED(SELECT CAST(j.key AS INTEGER) gid,j.value item,json_extract(j.value,'$.video.description') description,json_extract(s.value,'$.host.aliases') aliases FROM snapshot s,json_each(s.value,'$.candidates') j),
 ${text('SELECT gid id,description value,aliases,0 left_clipped,0 right_clipped FROM selected','ex','excerpt')},
 patched AS MATERIALIZED(SELECT json_set(value,'$.candidates',json((SELECT coalesce(json_group_array(json(item)),'[]') FROM(
 SELECT json_set(s.item,'$.video.description',json_extract(x.excerpt,'$.description'),'$.video.descriptionEdges',json(json_extract(x.excerpt,'$.descriptionEdges')),
 '$.peer',json(coalesce(p.value,'[]'))) item FROM selected s JOIN ex_result x ON x.id=s.gid LEFT JOIN peer_lists p ON p.kind='candidate' AND p.owner=s.gid ORDER BY s.gid))),
 '$.suspects',json((SELECT coalesce(json_group_array(json(item)),'[]') FROM(SELECT json_set(o.value,'$.peer',json(coalesce(p.value,'[]'))) item FROM snapshot s,json_each(s.value,'$.suspects') o LEFT JOIN peer_lists p ON p.kind='suspect' AND p.owner=CAST(o.key AS INTEGER) ORDER BY CAST(o.key AS INTEGER))))) value FROM snapshot)
 SELECT CASE WHEN json_type(value)='null' OR NOT ${authorized} THEN NULL ELSE value END wire,${profile} profile,${authorized} authorized FROM patched`;


export const discoveryIdentitiesSql=`WITH input AS MATERIALIZED(SELECT json(?) request),matched AS MATERIALIZED(
 SELECT e.id,substr(coalesce(e.display_name,e.raw_name),1,32) name,CASE WHEN e.platform='youtube' THEN substr(e.platform_channel_id,1,64) ELSE substr(e.secondary_channel_id,1,64) END youtube
 FROM public__external_streamer e WHERE e.review_status='approved' AND NOT ${rejected('e.id')}
 AND((e.platform='youtube' AND EXISTS(SELECT 1 FROM json_each((SELECT request FROM input),'$.channels') WHERE value=e.platform_channel_id))
 OR(e.secondary_platform='youtube' AND EXISTS(SELECT 1 FROM json_each((SELECT request FROM input),'$.channels') WHERE value=e.secondary_channel_id)))),
 bounded AS(SELECT * FROM matched WHERE youtube IN(SELECT youtube FROM matched GROUP BY youtube HAVING count(*)=1) ORDER BY id LIMIT 50),
 payload AS MATERIALIZED(SELECT coalesce(json_group_array(json_object('id',id,'name',name,'youtube',youtube)),'[]') value FROM bounded)
 SELECT CASE WHEN ${jsonbCanonicalBytes('value')}<=10000 THEN value ELSE '[]' END wire,${profile} profile FROM payload`;

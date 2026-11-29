import {readFileSync} from 'node:fs';
import {INGEST_CLOCK_SQL as clock} from './ingest-schema.mjs';
import {YOUTUBE_CLOCK_MS as ms} from './youtube-admission-schema.mjs';
const uuid="(lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||substr(lower(hex(randomblob(2))),2)||'-8'||substr(lower(hex(randomblob(2))),2)||'-'||lower(hex(randomblob(6))))";
// Compile the two existing pure SQL constants, not a second policy copy.
const orgSource=readFileSync(new URL('../../packages/db/src/collab-constants.ts',import.meta.url),'utf8');
const orgMatch=orgSource.match(/export const ORG_CHANNEL_SLUGS = (.*) as const;/);
if(!orgMatch)throw Error('Reverse mention organization policy shape changed');
const orgs=JSON.parse(orgMatch[1].replaceAll("'",'"'));
if(!orgs.every(v=>typeof v==='string'&&/^[a-z-]+$/.test(v)))throw Error('Invalid organization slug policy');
const orgSQL='('+orgs.map(v=>"'"+v+"'").join(',')+')';
const provenanceSource=readFileSync(new URL('../../packages/db/src/collab-provenance.ts',import.meta.url),'utf8');
const arm=provenanceSource.split("case 'reverse_mention':")[1]?.split("case 'regex':")[0];
const tick=String.fromCharCode(96),provenance=arm?.split('return '+tick)[1]?.split(tick)[0];
if(!provenance||provenance.includes('$'))throw Error('Reverse mention provenance policy shape changed');
const eligible=row=>row+".status IN ('live','scheduled') AND "+row+".is_hidden=0 AND EXISTS(SELECT 1 FROM public__channel c WHERE c.id="+row+".channel_id AND c.is_active=1 AND c.review_status='approved' AND c.slug NOT IN "+orgSQL+")";
const anchor=row=>'coalesce('+row+'.actual_start_at,'+row+'.scheduled_start_at,'+row+'.created_at)';
const epoch=value=>"(unixepoch(substr("+value+",1,19)||'Z')+CASE WHEN CAST(substr("+value+",21,6) AS INTEGER)>500000 OR (unixepoch(substr("+value+",1,19)||'Z')>=0 AND CAST(substr("+value+",21,6) AS INTEGER)=500000) THEN 1 ELSE 0 END)";
const p=k=>"json_extract(NEW.request,'$."+k+"')";
const op="(SELECT request FROM app_reverse_operation WHERE id=1)";
const a=k=>"json_extract("+op+",'$.streams['||"+k+"||']')";
const field=(index,key)=>"json_extract("+a(index)+",'$."+key+"')";
const broadcast=(source,target,channel)=>"NOT EXISTS(SELECT 1 FROM public__stream_event_stream source_member JOIN public__stream_event source_event ON source_event.id=source_member.event_id JOIN public__stream_event_stream sibling_member ON sibling_member.event_id=source_event.id JOIN public__stream sibling ON sibling.id=sibling_member.stream_id WHERE source_member.stream_id="+source+" AND source_event.ends_at IS NULL AND sibling.channel_id="+channel+" AND sibling.id<>"+target+" AND NOT EXISTS(SELECT 1 FROM public__stream_event_stream target_member WHERE target_member.stream_id="+target+" AND target_member.event_id=source_event.id))";
const target=field('NEW.target_idx','id'),source=field('NEW.source_idx','id'),targetChannel=field('NEW.target_idx','channelId'),sourceChannel=field('NEW.source_idx','channelId');
const guard=broadcast(source,target,targetChannel)+' AND '+broadcast(target,source,sourceChannel);
const sourceEvent="(SELECT event_id FROM app_reverse_event_map WHERE stream_id="+source+")";
const eventTiming="UPDATE public__stream_event SET starts_at=(SELECT min("+anchor('s')+") FROM public__stream_event_stream m JOIN public__stream s ON s.id=m.stream_id WHERE m.event_id="+sourceEvent+"),ends_at=(SELECT CASE WHEN min(s.status='ended')=1 THEN max(coalesce(s.actual_end_at,s.scheduled_start_at,s.created_at)) END FROM public__stream_event_stream m JOIN public__stream s ON s.id=m.stream_id WHERE m.event_id="+sourceEvent+"),updated_at="+clock+" WHERE id="+sourceEvent+" AND (SELECT just_attached FROM app_reverse_operation WHERE id=1)=1;";
export const reverseMentionSchemaStatements=[
 {id:'reverse-mention-revision',sql:"CREATE TABLE app_reverse_revision(id INTEGER PRIMARY KEY CHECK(id=1),generation TEXT NOT NULL,candidate_revision INTEGER NOT NULL DEFAULT 0 CHECK(candidate_revision BETWEEN 0 AND 9007199254740991)) STRICT"},
 {id:'reverse-mention-revision-seed',sql:'INSERT INTO app_reverse_revision(id,generation)VALUES(1,'+uuid+')'},
 {id:'reverse-mention-text-version',sql:"CREATE TABLE app_reverse_text(stream_id TEXT PRIMARY KEY REFERENCES public__stream(id) ON DELETE CASCADE ON UPDATE CASCADE,revision TEXT NOT NULL) STRICT"},
 {id:'reverse-mention-text-insert',sql:"CREATE TRIGGER app_reverse_text_insert AFTER INSERT ON public__stream BEGIN INSERT INTO app_reverse_text(stream_id,revision)VALUES(NEW.id,"+uuid+");END"},
 {id:'reverse-mention-text-update',sql:"CREATE TRIGGER app_reverse_text_update AFTER UPDATE OF title,description ON public__stream WHEN OLD.title IS NOT NEW.title OR OLD.description IS NOT NEW.description BEGIN UPDATE app_reverse_text SET revision="+uuid+" WHERE stream_id=NEW.id;END"},
 {id:'reverse-mention-candidates',sql:"CREATE VIEW app_reverse_candidate AS SELECT s.id,s.channel_id,c.slug host_slug,c.display_name host_name,s.title,s.description,s.status,s.scheduled_start_at,t.revision text_hash,CAST("+epoch(anchor('s'))+" AS TEXT) anchor_epoch FROM public__stream s JOIN public__channel c ON c.id=s.channel_id JOIN app_reverse_text t ON t.stream_id=s.id WHERE "+eligible('s')},
 {id:'reverse-mention-operation',sql:"CREATE TABLE app_reverse_operation(id INTEGER PRIMARY KEY CHECK(id=1),request_id TEXT NOT NULL,request TEXT NOT NULL CHECK(json_valid(request) AND length(CAST(request AS BLOB))<=1048576),started_ms INTEGER,final_ms INTEGER,linked INTEGER NOT NULL DEFAULT 0,unlinked INTEGER NOT NULL DEFAULT 0,attached INTEGER NOT NULL DEFAULT 0,just_attached INTEGER NOT NULL DEFAULT 0) STRICT"},
 {id:'reverse-mention-event-map',sql:"CREATE TABLE app_reverse_event_map(stream_id TEXT PRIMARY KEY,event_id TEXT NOT NULL) STRICT"},
 {id:'reverse-mention-actions',sql:"CREATE TABLE app_reverse_action(ordinal INTEGER PRIMARY KEY,target_idx INTEGER NOT NULL,source_idx INTEGER NOT NULL,write_target INTEGER NOT NULL CHECK(write_target IN(0,1))) STRICT"},
 {id:'reverse-mention-action-apply',sql:"CREATE TRIGGER app_reverse_action_apply AFTER INSERT ON app_reverse_action BEGIN "+
  "INSERT INTO public__stream_collaborator(stream_id,raw_name,matched_channel_id,match_score,confidence,review_status,source) "+
  "SELECT pair.stream_id,pair.name,pair.channel_id,NULL,1,'approved','reverse_mention' FROM(SELECT "+target+" stream_id,"+field('NEW.source_idx','name')+" name,"+sourceChannel+" channel_id,NEW.write_target should_write UNION ALL SELECT "+source+','+field('NEW.target_idx','name')+','+targetChannel+",1) pair WHERE pair.should_write AND "+guard+" AND NOT EXISTS(SELECT 1 FROM public__stream_collaborator known WHERE known.stream_id=pair.stream_id AND known.matched_channel_id=pair.channel_id) ON CONFLICT(stream_id,raw_name) DO NOTHING;"+
  "UPDATE app_reverse_operation SET linked=linked+changes() WHERE id=1;"+
  "INSERT INTO public__stream_event_stream(event_id,stream_id,added_reason) SELECT e.id,"+target+",'reverse_mention:'||"+field('NEW.source_idx','slug')+" FROM public__stream_event e WHERE NEW.write_target=1 AND e.id="+sourceEvent+" AND NOT EXISTS(SELECT 1 FROM app_reverse_event_map WHERE stream_id="+target+") AND e.ends_at IS NULL AND (SELECT count(DISTINCT s.channel_id) FROM public__stream_event_stream m JOIN public__stream s ON s.id=m.stream_id WHERE m.event_id=e.id)<=6 AND "+guard+" AND EXISTS(SELECT 1 FROM public__stream_collaborator approved WHERE approved.stream_id="+target+" AND approved.matched_channel_id="+sourceChannel+" AND approved.review_status='approved') AND EXISTS(SELECT 1 FROM public__stream_event_stream source_member WHERE source_member.stream_id="+source+" AND source_member.event_id=e.id) ON CONFLICT(stream_id) DO NOTHING;"+
  "UPDATE app_reverse_operation SET just_attached=changes(),attached=attached+changes() WHERE id=1;"+eventTiming+
  "INSERT INTO app_reverse_event_map(stream_id,event_id) SELECT "+target+','+sourceEvent+" WHERE (SELECT just_attached FROM app_reverse_operation WHERE id=1)=1 ON CONFLICT(stream_id) DO NOTHING;END"},
 {id:'reverse-mention-operation-apply',sql:"CREATE TRIGGER app_reverse_operation_apply AFTER INSERT ON app_reverse_operation BEGIN "+
  "SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM app_postgres_text_profile WHERE id="+p('profile')+") OR NOT EXISTS(SELECT 1 FROM app_reverse_revision WHERE id=1 AND generation="+p('generation')+" AND candidate_revision="+p('revision')+") THEN RAISE(ABORT,'stale reverse mention candidate snapshot or profile') END;"+
  "SELECT CASE WHEN coalesce(json_array_length("+p('streams')+"),251)>250 OR coalesce(json_array_length("+p('actions')+"),62501)>62500 OR coalesce(json_array_length("+p('channels')+"),251)>250 OR length("+p('evaluated')+") IS NOT json_array_length("+p('streams')+")*json_array_length("+p('channels')+") OR length("+p('intended')+") IS NOT length("+p('evaluated')+") OR "+p('evaluated')+" GLOB '*[^01]*' OR "+p('intended')+" GLOB '*[^01]*' THEN RAISE(ABORT,'reverse mention plan bound') END;"+
  "UPDATE app_reverse_operation SET started_ms="+ms+" WHERE id=1;"+
  "INSERT INTO app_reverse_event_map(stream_id,event_id) SELECT m.stream_id,m.event_id FROM public__stream_event_stream m JOIN public__stream_event e ON e.id=m.event_id WHERE m.stream_id IN(SELECT json_extract(value,'$.id') FROM json_each("+p('streams')+")) AND e.ends_at IS NULL;"+
  "INSERT INTO app_reverse_action(ordinal,target_idx,source_idx,write_target) SELECT CAST(key AS INTEGER),json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]') FROM json_each("+p('actions')+") ORDER BY CAST(key AS INTEGER);"+
  "DELETE FROM public__stream_collaborator WHERE id IN(SELECT sc.id FROM public__stream_collaborator sc JOIN public__channel c ON c.id=sc.matched_channel_id JOIN json_each("+p('streams')+") s ON json_extract(s.value,'$.id')=sc.stream_id JOIN json_each("+p('channels')+") ch ON ch.value=sc.matched_channel_id WHERE "+p('completeCoverage')+"=1 AND substr("+p('evaluated')+",CAST(s.key AS INTEGER)*json_array_length("+p('channels')+")+CAST(ch.key AS INTEGER)+1,1)='1' AND substr("+p('intended')+",CAST(s.key AS INTEGER)*json_array_length("+p('channels')+")+CAST(ch.key AS INTEGER)+1,1)='0' AND "+provenance+");"+
  "UPDATE app_reverse_operation SET unlinked=changes() WHERE id=1;END"},
 {id:'reverse-mention-operation-final',sql:"CREATE TRIGGER app_reverse_operation_final AFTER UPDATE OF final_ms ON app_reverse_operation BEGIN SELECT CASE WHEN NEW.final_ms IS NULL OR NEW.started_ms IS NULL OR NEW.final_ms<NEW.started_ms OR NEW.final_ms-NEW.started_ms>=5000 THEN RAISE(ABORT,'expired reverse mention transaction') END;DELETE FROM app_reverse_action;DELETE FROM app_reverse_event_map;DELETE FROM app_reverse_operation WHERE id=1;END"}
];
for(const event of ['INSERT','UPDATE','DELETE']){
 const predicate=event==='INSERT'?eligible('NEW'):event==='DELETE'?eligible('OLD'):'(('+eligible('OLD')+') OR ('+eligible('NEW')+')) AND (OLD.id IS NOT NEW.id OR OLD.channel_id IS NOT NEW.channel_id OR OLD.status IS NOT NEW.status OR OLD.is_hidden IS NOT NEW.is_hidden OR OLD.title IS NOT NEW.title OR coalesce(OLD.description,\'\') IS NOT coalesce(NEW.description,\'\') OR '+epoch(anchor('OLD'))+' IS NOT '+epoch(anchor('NEW'))+')';
 reverseMentionSchemaStatements.push({id:'reverse-mention-stream-'+event,sql:'CREATE TRIGGER app_reverse_stream_'+event+' AFTER '+event+" ON public__stream WHEN "+predicate+" BEGIN UPDATE app_reverse_revision SET candidate_revision=candidate_revision+1 WHERE id=1;END"});
 // A channel without candidate broadcasts cannot change the source digest.
 // Delete must observe eligibility before foreign-key cascades remove streams.
 if(event==='INSERT')continue;
 const host=row=>row+".is_active=1 AND "+row+".review_status='approved' AND "+row+".slug NOT IN "+orgSQL;
 const hasStreams="EXISTS(SELECT 1 FROM public__stream s WHERE s.channel_id=OLD.id AND s.status IN ('live','scheduled') AND s.is_hidden=0)";
 const changed=event==='DELETE'?'('+host('OLD')+') AND '+hasStreams:'((('+host('OLD')+') IS NOT ('+host('NEW')+')) OR OLD.id IS NOT NEW.id) AND '+hasStreams;
 reverseMentionSchemaStatements.push({id:'reverse-mention-channel-'+event,sql:'CREATE TRIGGER app_reverse_channel_'+event+(event==='DELETE'?' BEFORE ':' AFTER ')+event+' ON public__channel WHEN '+changed+' BEGIN UPDATE app_reverse_revision SET candidate_revision=candidate_revision+1 WHERE id=1;END'});
}

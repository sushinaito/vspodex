import {postgresLowerSql as folded} from '../../packages/db/src/d1/postgres-lower-sql.mjs';
import {blockedAccountSchemaStatements,blockedAccountCondition} from './blocked-account-schema.mjs';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {INGEST_CLOCK_SQL as clock} from './ingest-schema.mjs';
import {YOUTUBE_CLOCK_MS as ms} from './youtube-admission-schema.mjs';

// Read the same generated profile used by the worker. Never generate a second,
// potentially different Unicode mapping during a schema build.
const source=readFileSync(new URL('../../packages/db/src/d1/postgres-text-profile.ts',import.meta.url),'utf8');
export const identityTextProfile=JSON.parse(source.match(/Object\.freeze\((\{[\s\S]*?\})\)/)[1]);
const pairs=name=>Array.from(source.split('export const '+name)[1].split('];')[0].matchAll(/\[(\d+),(\d+)\]/g),m=>[Number(m[1]),Number(m[2])]);
const lower=pairs('POSTGRES_LOWER_PAIRS'),words=pairs('POSTGRES_WORD_RANGES');
if(createHash('sha256').update(JSON.stringify({words,lower})).digest('hex')!==identityTextProfile.sha256)throw Error('PostgreSQL identity profile drift');
const literal=s=>"'"+s.replaceAll("'","''")+"'";
const columns=['raw_name','platform_handle','platform_channel_id','secondary_handle','secondary_channel_id'];
const changed=columns.map(c=>'OLD.'+c+' IS NOT NEW.'+c).join(' OR ');
const values="json_each(json_object("+columns.map(c=>literal(c)+',NEW.'+c).join(',')+')) v';

/** SQLite lower() is ASCII-only. Scalar lookup also preserves PostgreSQL's
 * dotted-I and non-contextual sigma behavior, unlike JS lowercasing. */

const p=key=>"json_extract(NEW.request,'$."+key+"')";
const picked="(SELECT owner_id FROM app_classifier_discovery WHERE id=1)";
const lane="CASE WHEN "+p('external.platformHandle')+" IS NOT NULL AND "+p('external.platformHandle')+"<>'' THEN 'platform_handle' WHEN "+p('external.platformChannelId')+" IS NOT NULL AND "+p('external.platformChannelId')+"<>'' THEN 'platform_channel_id' ELSE 'raw_name' END";
const key="CASE WHEN "+lane+"='platform_handle' THEN "+p('handleKey')+" WHEN "+lane+"='platform_channel_id' THEN "+p('channelKey')+" ELSE "+p('rawKey')+" END";

const inputColumns={
 raw_name:p('external.rawName'),platform:p('external.platform'),channel_url:p('external.channelUrl'),
 platform_handle:"CASE WHEN "+lane+"='platform_handle' THEN "+p('external.platformHandle')+" ELSE NULL END",
 platform_channel_id:"CASE WHEN "+lane+"='platform_channel_id' THEN "+p('external.platformChannelId')+" ELSE NULL END",
};
const inputCheck=blockedAccountCondition(folded,c=>inputColumns[c]??'NULL');

export const externalIdentitySchemaStatements=[
 {id:'postgres-text-profile',sql:'CREATE TABLE app_postgres_text_profile(id TEXT PRIMARY KEY NOT NULL) STRICT'},
 {id:'postgres-text-profile-initial',sql:'INSERT INTO app_postgres_text_profile VALUES('+literal(identityTextProfile.id)+')'},
 {id:'postgres-lower',sql:'CREATE TABLE app_postgres_lower(scalar INTEGER PRIMARY KEY,mapped TEXT NOT NULL) STRICT'},
 {id:'postgres-lower-initial',sql:'INSERT INTO app_postgres_lower(scalar,mapped)VALUES'+lower.map(([a,b])=>'('+a+',char('+b+'))').join(',')},
 {id:'external-identity-key',sql:"CREATE TABLE app_external_identity_key(owner_id TEXT NOT NULL REFERENCES public__external_streamer(id) ON DELETE CASCADE ON UPDATE CASCADE,lane TEXT NOT NULL CHECK(lane IN("+columns.map(literal).join(',')+")),value TEXT NOT NULL,PRIMARY KEY(owner_id,lane),UNIQUE(lane,value)) STRICT"},
];
for(const table of ['app_postgres_text_profile','app_postgres_lower'])for(const op of ['INSERT','UPDATE','DELETE']){
 externalIdentitySchemaStatements.push({id:table+'-immutable-'+op,sql:'CREATE TRIGGER '+table+'_immutable_'+op+' BEFORE '+op+' ON '+table+" BEGIN SELECT RAISE(ABORT,'immutable PostgreSQL text profile');END"});
}
for(const op of ['INSERT','UPDATE']){
 const event=op==='UPDATE'?'UPDATE OF id,'+columns.join(','):op;
 const when=op==='UPDATE'?' WHEN OLD.id IS NOT NEW.id OR '+changed:'';
 externalIdentitySchemaStatements.push(
  {id:'external-identity-validate-'+op,sql:'CREATE TRIGGER app_external_identity_validate_'+op+' BEFORE '+event+' ON public__external_streamer'+when+' BEGIN '+
    "SELECT CASE WHEN EXISTS(SELECT 1 FROM "+values+" WHERE instr(value,char(0))>0) THEN RAISE(ABORT,'NUL in external identity') END;"+
    'SELECT CASE WHEN EXISTS(SELECT 1 FROM '+values+' JOIN app_external_identity_key k ON k.lane=v.key AND k.value='+folded('v.value')+
      ' WHERE v.type<>'+literal('null')+' AND k.owner_id<>NEW.id'+(op==='UPDATE'?' AND k.owner_id<>OLD.id':'')+
      ") THEN RAISE(ABORT,'external identity unique constraint') END;END"},
  {id:'external-identity-maintain-'+op,sql:'CREATE TRIGGER app_external_identity_maintain_'+op+' AFTER '+event+' ON public__external_streamer'+when+' BEGIN '+
    (op==='UPDATE'?'DELETE FROM app_external_identity_key WHERE owner_id IN(OLD.id,NEW.id);':'')+
    'INSERT INTO app_external_identity_key(owner_id,lane,value) SELECT NEW.id,v.key,'+folded('v.value')+' FROM '+values+" WHERE v.type<>'null';END"}
 );
}
externalIdentitySchemaStatements.push(
 {id:'classifier-discovery',sql:"CREATE TABLE app_classifier_discovery(id INTEGER PRIMARY KEY CHECK(id=1),request_id TEXT NOT NULL,request TEXT NOT NULL CHECK(json_valid(request) AND length(CAST(request AS BLOB))<=16384),owner_id TEXT,linked INTEGER,wire TEXT CHECK(wire IS NULL OR length(CAST(wire AS BLOB))<=4096),started_ms INTEGER,final_ms INTEGER) STRICT"},
 {id:'classifier-discovery-apply',sql:'CREATE TRIGGER app_classifier_discovery_apply AFTER INSERT ON app_classifier_discovery BEGIN '+
   'SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM app_postgres_text_profile WHERE id='+p('profile')+") THEN RAISE(ABORT,'unverified identity text profile') END;"+
   'UPDATE app_classifier_discovery SET started_ms='+ms+',owner_id='+
     '(SELECT e.id FROM public__external_streamer e WHERE e.secondary_platform='+p('external.platform')+
       ' AND (coalesce('+p('external.platformHandle')+",'')<>'' OR coalesce("+p('external.platformChannelId')+",'')<>'')"+
       ' AND e.id IN(SELECT owner_id FROM app_external_identity_key WHERE (lane='+literal('secondary_handle')+' AND value='+p('handleKey')+') OR (lane='+literal('secondary_channel_id')+' AND value='+p('channelKey')+')) LIMIT 1) WHERE id=1;'+
   'SELECT CASE WHEN '+picked+' IS NULL AND ('+inputCheck+") THEN RAISE(ABORT,'external_streamer_wrong_kamito_account_check') END;"+
   'UPDATE app_classifier_discovery SET owner_id=coalesce(owner_id,(SELECT owner_id FROM app_external_identity_key WHERE lane='+lane+' AND value='+key+')) WHERE id=1;'+
   'UPDATE public__external_streamer SET updated_at='+clock+' WHERE id='+picked+';'+
   'INSERT INTO public__external_streamer(id,raw_name,platform,channel_url,platform_handle,platform_channel_id,first_seen_stream_id,created_at,updated_at) '+
     'SELECT '+p('newId')+','+p('external.rawName')+','+p('external.platform')+','+p('external.channelUrl')+
     ",CASE WHEN "+lane+"='platform_handle' THEN "+p('external.platformHandle')+" ELSE NULL END,CASE WHEN "+lane+"='platform_channel_id' THEN "+p('external.platformChannelId')+' ELSE NULL END,'+
     p('hostStreamId')+','+clock+','+clock+' WHERE '+picked+' IS NULL;'+
   'UPDATE app_classifier_discovery SET owner_id=coalesce(owner_id,'+p('newId')+') WHERE id=1;'+
   'INSERT INTO public__stream_collaborator(stream_id,raw_name,matched_channel_id,external_streamer_id,match_score,confidence,review_status,source,created_at) VALUES('+
     p('hostStreamId')+','+p('external.rawName')+",NULL,"+picked+",NULL,1,'pending','regex',"+clock+") ON CONFLICT(stream_id,raw_name) DO NOTHING;"+
   'UPDATE app_classifier_discovery SET linked=changes() WHERE id=1;'+
   "UPDATE app_classifier_discovery SET wire=(SELECT json_object('id',e.id,'firstSeenStreamId',e.first_seen_stream_id,'linked',json(CASE WHEN linked=1 THEN 'true' ELSE 'false' END),'approved',json(CASE WHEN e.review_status='approved' THEN 'true' ELSE 'false' END)) FROM public__external_streamer e WHERE e.id=owner_id) WHERE id=1;END"},
 {id:'classifier-discovery-final',sql:'CREATE TRIGGER app_classifier_discovery_final AFTER UPDATE OF final_ms ON app_classifier_discovery BEGIN '+
   "SELECT CASE WHEN NEW.final_ms IS NULL OR NEW.started_ms IS NULL OR NEW.final_ms<NEW.started_ms OR NEW.final_ms-NEW.started_ms>=1000 THEN RAISE(ABORT,'expired classifier discovery') END;DELETE FROM app_classifier_discovery WHERE id=1;END"}
);

externalIdentitySchemaStatements.push(...blockedAccountSchemaStatements(folded));

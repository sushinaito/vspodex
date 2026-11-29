import {adminPagesSchemaStatements} from './admin-pages-schema.mjs';
import {searchSchemaStatements} from './search-schema.mjs';
import {applyReadinessLedger} from './readiness-ledger.mjs';
import {authSyncSchemaStatements} from './auth-sync-schema.mjs';
import {notesSchemaStatements} from './notes-schema.mjs';
import {viewerRetentionSchemaStatements,viewerRetentionSourceFingerprints} from './viewer-retention-schema.mjs';
import {authIdentitySchemaStatements,authIdentityAccountGuardStatements,assertAuthIdentityCatalog} from './auth-identity-schema.mjs';
import {songSearchSchemaStatements} from './song-search-schema.mjs';
import {jsonbStorageBytes} from './jsonb-storage-sql.mjs';
import {cursorEvidenceSchemaStatements,cursorEvidenceSourceFingerprints} from './cursor-evidence-schema.mjs';
import {discoveryTextSchemaStatements,discoveryTextSourceFingerprints,discoveryTextProfile} from './discovery-text-schema.mjs';
import {correctionClassificationSchemaStatements} from './correction-classification-schema.mjs';
import {correctionTwitchSchemaStatements} from './correction-twitch-schema.mjs';
import {correctionToolSchemaStatements} from './correction-tools-schema.mjs';
import {correctionAdmissionSourceFingerprints,correctionAdmissionSchemaStatements} from './correction-admission-schema.mjs';
import {cursorEventSourceFingerprints,correctionEventSchemaStatements} from './cursor-event-schema.mjs';
import {cursorReviewSchemaStatements,cursorReviewSourceFingerprints} from './cursor-review-schema.mjs';
import {notificationSchemaStatements} from './notification-schema.mjs';
import {playlistSchemaStatements} from './playlist-schema.mjs';
import {reverseMentionSchemaStatements} from './reverse-mentions-schema.mjs';
import {collaboratorMaintenanceSchemaStatements} from './collaborator-maintenance-schema.mjs';
import {blockedAccountSourceFingerprints} from './blocked-account-schema.mjs';
import {externalIdentitySchemaStatements,identityTextProfile} from './external-identity-schema.mjs';
import {externalHistorySchemaStatements} from './external-history-schema.mjs';
import {externalTwitchSchemaStatements} from './external-twitch-schema.mjs';
import {externalLiveObservationSchemaStatements,externalLiveObservationSourceFingerprints} from './external-live-observation-schema.mjs';
import {externalLiveFinishSchemaStatements} from './external-live-finish-schema.mjs';
import {externalLiveQueueSchemaStatements,externalLiveQueueSourceFingerprints} from './external-live-queue-schema.mjs';
import {externalLiveCupStartSchemaStatements,externalLiveCupStartSourceFingerprints} from './external-live-cup-start-schema.mjs';
import ports from './schema-ports.json' with {type:'json'};
import { createContract } from './transfer.mjs';
import {classifierSchemaStatements} from './classifier-schema.mjs';
import {ingestSchemaStatements,ingestSourceFingerprints} from './ingest-schema.mjs';
import {websubSchemaStatements} from './websub-schema.mjs';
import {streamAvailabilitySchemaStatements} from './stream-availability-schema.mjs';
import {youtubeAdmissionSchemaStatements,youtubeAdmissionSourceFingerprints} from './youtube-admission-schema.mjs';
import {youtubeStatusSchemaStatements,youtubeStatusSourceFingerprints} from './youtube-status-schema.mjs';
import {youtubeFeatureSchemaStatements,youtubeFeatureSourceFingerprints} from './youtube-features-schema.mjs';
import {youtubeModeSchemaStatements,youtubeModeSourceFingerprints} from './youtube-mode-schema.mjs';
import {workerCommandsSchemaStatements} from './worker-commands-schema.mjs';
import {chatSchemaStatements} from './chat-schema.mjs';
import {crCupPredictionSchemaStatements,crCupPredictionSourceFingerprints} from './cr-cup-prediction-schema.mjs';

const q=name=>'"'+name.replaceAll('"','""')+'"';
const lit=value=>"'"+value.replaceAll("'","''")+"'";
const nameOf=(schema,name)=>schema+'__'+name;
const actions={a:'NO ACTION',c:'CASCADE',n:'SET NULL',r:'RESTRICT',d:'SET DEFAULT'};
function uuidCheck(value) {
  return `length(${value})=36 AND substr(${value},9,1)='-' AND substr(${value},14,1)='-' AND substr(${value},19,1)='-' AND substr(${value},24,1)='-' AND length(replace(${value},'-',''))=32 AND ${value} NOT GLOB '*[^0-9a-f-]*'`;
}
function qualify(expression,columns) {
  const names=new Set(columns.map(c=>c.name));
  // These are reviewed static expressions, not application/runtime SQL. Keep
  // quoted literals intact when qualifying references in a trigger's NEW row.
  return expression.replace(/'(?:[^']|'')*'|\b[a-zA-Z_][a-zA-Z_0-9]*\b/g,
    token=>names.has(token)?'NEW.'+q(token):token);
}
function types(column) {
  const c=q(column.name),checks=[];
  if(column.type==='boolean') checks.push(`${c} IN (0,1)`);
  if(column.type==='smallint') checks.push(`${c} BETWEEN -32768 AND 32767`);
  if(column.type==='integer') checks.push(`${c} BETWEEN -2147483648 AND 2147483647`);
  if(column.type==='uuid') checks.push(uuidCheck(c));
  if(column.type==='jsonb') checks.push(`json_valid(${c})`);
  if(column.type.endsWith('[]')) checks.push(`json_valid(${c}) AND json_type(${c})='array'`);
  if(column.type==='date') checks.push(`length(${c})=10 AND ${c} GLOB '????-??-??' AND substr(${c},1,4)<>'0000' AND date(${c})=${c}`);
  if(column.type==='timestamp with time zone') checks.push(`length(${c})=27 AND ${c} GLOB '????-??-??T??:??:??.??????Z' AND substr(${c},1,4)<>'0000' AND substr(${c},21,6) NOT GLOB '*[^0-9]*' AND strftime('%Y-%m-%dT%H:%M:%S',substr(${c},1,19)||'Z')=substr(${c},1,19)`);
  if(column.enumValues) checks.push(`${c} IN (${column.enumValues.map(lit).join(',')})`);
  return checks.map(expr=>`CHECK (${c} IS NULL OR coalesce((${expr}),0))`).join(' ');
}

/**
 * Compile only explicit, definition-pinned ports. The opt-in incomplete output
 * exists for LOCAL D1 integration during implementation. It is deliberately not
 * a deploy command, and the default refuses all unresolved runtime work.
 */
export function buildSchema(catalog,{allowIncompleteForLocalTests=false,skipLedger=false}={}) {
  assertAuthIdentityCatalog(catalog);
  for(const [name,fingerprint] of Object.entries({...viewerRetentionSourceFingerprints,...cursorEvidenceSourceFingerprints,...discoveryTextSourceFingerprints,...correctionAdmissionSourceFingerprints,...cursorEventSourceFingerprints,...blockedAccountSourceFingerprints,...ingestSourceFingerprints,...youtubeAdmissionSourceFingerprints,...youtubeStatusSourceFingerprints,...youtubeFeatureSourceFingerprints,...youtubeModeSourceFingerprints,...externalLiveQueueSourceFingerprints,...externalLiveObservationSourceFingerprints,...externalLiveCupStartSourceFingerprints,...crCupPredictionSourceFingerprints})) {
    if(catalog.functions.find(f=>f.schema==='public'&&f.name===name)?.definitionMd5!==fingerprint) throw new Error('Ingestion source definition drift: '+name);
  }
  for(const [name,hash] of Object.entries(cursorReviewSourceFingerprints)) {
    if(catalog.functions.find(f=>f.schema==='cursor_review'&&f.name===name)?.definitionMd5!==hash) throw new Error('Cursor source definition drift: '+name);
  }
  const contract=createContract(catalog),statements=[],afterTables=[],pending=[];
  const coverage={constraints:[],defaults:[],indexes:[]};
  statements.push(...authIdentitySchemaStatements);
  statements.push(...authSyncSchemaStatements);
  pending.push({kind:'discovery-text-profile',profile:discoveryTextProfile.id,reason:'Hosted PostgreSQL NFKC/lower semantics require attestation before activation.'});
  pending.push({kind:'text-profile',profile:identityTextProfile.id,reason:'Hosted PostgreSQL text profile attestation remains required before activation.'});
  pending.push({kind:'song-search-source-attestation',reason:'Hosted PostgreSQL song search text/collation and pg_trgm similarity threshold 0.3 require attestation before activation.'});
  pending.push({kind:'json-wire',reason:'Writers must preserve PostgreSQL JSON text canonicalization before the byte-based JSON checks; the import path already retains source text.'});
  pending.push({kind:'auth-boundary',reason:'Verified Supabase identity admission and idempotent user-deletion propagation must precede runtime activation.'});
  for(const table of contract.tables) {
    const source=catalog.tables.find(t=>t.schema+'.'+t.name===table.key),defs=[];
    for(const column of table.columns) {
      let defaultSQL='';
      if(column.default!==null) {
        if(!Object.hasOwn(ports.defaults,column.default)) throw new Error(`Unmapped default definition: ${table.key}.${column.name}`);
        defaultSQL=' DEFAULT '+ports.defaults[column.default];
        coverage.defaults.push({table:table.key,column:column.name,source:column.default,target:ports.defaults[column.default]});
      }
      defs.push(`${q(column.name)} ${column.storage}${column.nullable?'':' NOT NULL'}${defaultSQL} ${types(column)}`.trim());
      if(column.type.endsWith('[]')) {
        const ref='NEW.'+q(column.name);
        const invalid=column.type==='uuid[]'?`item.type NOT IN ('text','null') OR (item.type='text' AND NOT (${uuidCheck('item.value')}))`:`item.type NOT IN ('text','null')`;
        for(const event of ['INSERT','UPDATE']) afterTables.push({id:`${table.key}.${column.name}.array-${event}`,sql:`CREATE TRIGGER ${q(table.target+'__'+column.name+'__type_'+event)} BEFORE ${event} ON ${q(table.target)} BEGIN SELECT CASE WHEN ${ref} IS NOT NULL AND EXISTS(SELECT 1 FROM json_each(${ref}) item WHERE ${invalid}) THEN RAISE(ABORT,'array element type check') END; END`});
      }
    }
    for(const constraint of source.constraints) {
      const key=table.key+'.'+constraint.name;
      const item={key,source:constraint.definition};
      const columns=constraint.columns?.map(q).join(',');
      if(constraint.kind==='p') {defs.push(`CONSTRAINT ${q(constraint.name)} PRIMARY KEY (${columns})`);item.mode='primary-key';}
      else if(constraint.kind==='u') {defs.push(`CONSTRAINT ${q(constraint.name)} UNIQUE (${columns})`);item.mode='unique';}
      else if(constraint.kind==='f') {
        if(constraint.match!=='s'||constraint.deferrable||!actions[constraint.deleteAction]||!actions[constraint.updateAction]) throw new Error('Unsupported foreign-key semantics: '+key);
        const target=constraint.refSchema==='auth'&&constraint.refTable==='users'?'app_auth_identity':nameOf(constraint.refSchema,constraint.refTable);
        if(target!=='app_auth_identity'&&!contract.tables.some(t=>t.target===target)) throw new Error('Unknown foreign-key target: '+key);
        defs.push(`CONSTRAINT ${q(constraint.name)} FOREIGN KEY (${columns}) REFERENCES ${q(target)} (${constraint.refColumns.map(q).join(',')}) ON DELETE ${actions[constraint.deleteAction]} ON UPDATE ${actions[constraint.updateAction]}`);item.mode='foreign-key';
      } else if(constraint.kind==='c') {
        const port=ports.checks[key];
        if(!port||port.source!==constraint.definition) throw new Error('Check definition drift: '+key);
        Object.assign(item,port);
        if(port.mode==='identity-boundary') item.enforcedBy='database-enforced identity/account triggers';
        else if(port.mode==='archive-boundary') item.enforcedBy='atomic archive normalization and insert/update triggers';
        else if(port.mode==='jsonb-storage-boundary') {
          if(key!=='public.release_note.release_note_items_size_check') throw new Error('Unknown JSONB storage guard: '+key);
          item.enforcedBy='uncompressed PostgreSQL JSONB binary-size insert/update triggers';
          for(const event of ['INSERT','UPDATE']) afterTables.push({id:key+'.'+event,sql:`CREATE TRIGGER ${q(table.target+'__'+constraint.name+'__'+event)} BEFORE ${event} ON ${q(table.target)} BEGIN SELECT CASE WHEN coalesce(${jsonbStorageBytes('NEW."items"')}<=65536,0)=0 THEN RAISE(ABORT,'release_note_items_size_check') END; END`});
          pending.push({kind:'stored-jsonb-compression',table:table.key,reason:'Before full import, attest rebuilt JSONB size for every source release note; pg_column_size on an already compressed source datum can differ. Never silently drop or reject an existing source row.'});
        }
        else if(port.mode==='check') defs.push(`CONSTRAINT ${q(constraint.name)} CHECK (${port.expression})`);
        else if(port.mode==='trigger') {
          for(const event of ['INSERT','UPDATE']) afterTables.push({id:key+'.'+event,sql:`CREATE TRIGGER ${q(table.target+'__'+constraint.name+'__'+event)} BEFORE ${event} ON ${q(table.target)} BEGIN SELECT CASE WHEN (${qualify(port.expression,table.columns)}) IS FALSE THEN RAISE(ABORT,${lit(constraint.name+' check constraint')}) END; END`});
        } else pending.push({kind:'check',key,reason:port.reason});
      } else if(constraint.kind==='t') {item.mode='pending';pending.push({kind:'constraint-trigger',key,source:constraint.definition});}
      else throw new Error('Unsupported constraint: '+key);
      coverage.constraints.push(item);
    }
    statements.push({id:table.key,sql:`CREATE TABLE ${q(table.target)} (\n ${defs.join(',\n ')}\n) STRICT`});
    for(const index of source.indexes) {
      const key=table.key+'.'+index.name,port=ports.indexes[key];
      if(!port||port.source!==index.definition) throw new Error('Index definition drift: '+key);
      coverage.indexes.push({key,...port});
      if(port.mode==='index') afterTables.push({id:key,sql:`CREATE ${index.unique?'UNIQUE ':''}INDEX ${q(source.schema+'__'+index.name)} ON ${q(table.target)} (${port.expression})${port.predicate?' WHERE '+port.predicate:''}`});
      else if(port.mode==='pending') pending.push({kind:port.reason,key,source:index.definition});
    }
    for(const trigger of source.triggers) pending.push({kind:'trigger',table:table.key,...trigger});
    pending.push({kind:'authorization',table:table.key,rls:source.rls,policies:source.policies,grants:source.acl});
  }
  // This exact view has no side effects: legacy rows stop at strict_since, then
  // the shared admission ledger supplies totals. No date conversion or fallback.
  const view=catalog.tables.find(t=>t.schema==='public'&&t.name==='youtube_quota_report'&&t.kind==='v');
  if(!view||contract.views.length!==1||view.viewDefinition!==ports.views['public.youtube_quota_report'].source) throw new Error('View definition drift');
  afterTables.push({id:'public.youtube_quota_report',sql:ports.views['public.youtube_quota_report'].sql});
  for(const f of catalog.functions) pending.push({kind:'function',...f});
  statements.push(...afterTables,...ingestSchemaStatements,...websubSchemaStatements,...streamAvailabilitySchemaStatements,...youtubeAdmissionSchemaStatements,...youtubeStatusSchemaStatements,...youtubeFeatureSchemaStatements,...youtubeModeSchemaStatements,...classifierSchemaStatements,...externalLiveQueueSchemaStatements,...externalTwitchSchemaStatements,...externalLiveObservationSchemaStatements,...externalLiveFinishSchemaStatements,...externalLiveCupStartSchemaStatements,...externalHistorySchemaStatements,...externalIdentitySchemaStatements,...collaboratorMaintenanceSchemaStatements,...reverseMentionSchemaStatements,...playlistSchemaStatements,...notificationSchemaStatements,...cursorReviewSchemaStatements,...cursorEvidenceSchemaStatements,...correctionAdmissionSchemaStatements,...correctionToolSchemaStatements,...correctionEventSchemaStatements,...correctionTwitchSchemaStatements,...correctionClassificationSchemaStatements,...discoveryTextSchemaStatements,...songSearchSchemaStatements,...viewerRetentionSchemaStatements,...notesSchemaStatements,...searchSchemaStatements,...adminPagesSchemaStatements,...workerCommandsSchemaStatements,...chatSchemaStatements,...crCupPredictionSchemaStatements,...authIdentityAccountGuardStatements);
  // Every behaviour DDL cannot express is either resolved by the pinned ledger or stays pending.
  const ledger=skipLedger?{resolved:[],open:pending}:applyReadinessLedger(pending);
  const result={catalogHash:contract.hash,tables:contract.tables,statements,coverage,pending:ledger.open,resolved:ledger.resolved,runtimeReady:ledger.open.length===0};
  if(!allowIncompleteForLocalTests&&!result.runtimeReady) throw new Error(`Incomplete D1 runtime: ${ledger.open.length} unresolved behavior items`);
  return result;
}

import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {DISCOVERY_TEXT_PROFILE} from '../../packages/db/src/d1/discovery-text-profile.mjs';
export const discoveryTextSourceFingerprints={reverse_collaborator_mentions:'2e4fec30b359e490648a7f50e93e7e36',reverse_collaborator_excerpt:'0996657ce1cac88efbd7e30ed135ca31'};
export const discoveryTextProfile=DISCOVERY_TEXT_PROFILE;
const profile=JSON.parse(readFileSync(new URL('./fixtures/postgres-normalization-profile.json',import.meta.url)));
const {metadata,...data}=profile;
if(metadata.id!==DISCOVERY_TEXT_PROFILE.id||createHash('sha256').update(JSON.stringify(data)).digest('hex')!==metadata.sha256)throw Error('Discovery normalization profile drift');
const literal=value=>"'"+value.replaceAll("'","''")+"'";
export const discoveryTextSchemaStatements=[
 {id:'discovery-text-profile',sql:'CREATE TABLE app_discovery_text_profile(id TEXT PRIMARY KEY NOT NULL) STRICT'},
 {id:'discovery-text-profile-initial',sql:'INSERT INTO app_discovery_text_profile VALUES('+literal(metadata.id)+')'},
 {id:'discovery-decomposition',sql:'CREATE TABLE app_discovery_decomposition(cp INTEGER PRIMARY KEY,parts TEXT NOT NULL CHECK(json_valid(parts))) STRICT'},
 {id:'discovery-combining',sql:'CREATE TABLE app_discovery_combining(cp INTEGER PRIMARY KEY,cls INTEGER NOT NULL CHECK(cls BETWEEN 1 AND 255)) STRICT'},
 {id:'discovery-quick-check',sql:'CREATE TABLE app_discovery_quick_check(cp INTEGER PRIMARY KEY) STRICT'},
 {id:'discovery-composition',sql:'CREATE TABLE app_discovery_composition(a INTEGER NOT NULL,b INTEGER NOT NULL,cp INTEGER NOT NULL,PRIMARY KEY(a,b)) STRICT'},
];
for(const [table,rows,format]of [['app_discovery_quick_check',data.unsafe,cp=>'('+cp+')'],['app_discovery_decomposition',data.decompositions,([cp,parts])=>'('+cp+','+literal(JSON.stringify(parts))+')'],['app_discovery_combining',data.classes,row=>'('+row.join(',')+')'],['app_discovery_composition',data.pairs,row=>'('+row.join(',')+')']])for(let i=0;i<rows.length;i+=200)discoveryTextSchemaStatements.push({id:table+'-seed-'+i,sql:'INSERT INTO '+table+' VALUES'+rows.slice(i,i+200).map(format).join(',')});
for(const table of ['app_discovery_text_profile','app_discovery_decomposition','app_discovery_combining','app_discovery_composition','app_discovery_quick_check'])for(const op of ['INSERT','UPDATE','DELETE'])discoveryTextSchemaStatements.push({id:table+'-immutable-'+op,sql:`CREATE TRIGGER ${table}_immutable_${op} BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT,'immutable discovery normalization profile');END`});

// Only bounded selected descriptions are held here, within one atomic read batch.
discoveryTextSchemaStatements.push({id:'discovery-read-snapshot',sql:"CREATE TABLE app_discovery_snapshot(id INTEGER PRIMARY KEY CHECK(id=1),value TEXT NOT NULL CHECK(json_valid(value) AND length(CAST(value AS BLOB))<=524288)) STRICT"});

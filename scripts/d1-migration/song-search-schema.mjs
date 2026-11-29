import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createPostgresTrigramMatcher} from '../../packages/db/src/d1/postgres-trigram-core.mjs';
import {prepareSongSearchWithTokenizer} from '../../packages/db/src/d1/song-search-core.mjs';
const source=readFileSync(new URL('../../packages/db/src/d1/postgres-text-profile.ts',import.meta.url),'utf8');
export const songSearchTextProfile=JSON.parse(source.match(/Object\.freeze\((\{[\s\S]*?\})\)/)[1]);
const pairs=name=>Array.from(source.split('export const '+name)[1].split('];')[0].matchAll(/\[(\d+),(\d+)\]/g),m=>[Number(m[1]),Number(m[2])]);
const lower=pairs('POSTGRES_LOWER_PAIRS'),words=pairs('POSTGRES_WORD_RANGES');
if(createHash('sha256').update(JSON.stringify({words,lower})).digest('hex')!==songSearchTextProfile.sha256)throw Error('Song text profile drift');
const matcher=createPostgresTrigramMatcher(lower,words);
export const prepareSongSearch=entries=>prepareSongSearchWithTokenizer(entries,matcher.postgresTrigrams);
export const songSearchSchemaStatements=[
 {id:'song-search-document',sql:'CREATE TABLE app_song_search_document(song_id TEXT PRIMARY KEY NOT NULL REFERENCES public__song(id) ON DELETE CASCADE ON UPDATE CASCADE,trigram_count INTEGER CHECK(trigram_count IS NULL OR trigram_count BETWEEN 0 AND 65537)) STRICT'},
 {id:'song-search-dirty',sql:'CREATE INDEX app_song_search_dirty ON app_song_search_document(song_id) WHERE trigram_count IS NULL'},
 {id:'song-search-trigram',sql:"CREATE TABLE app_song_search_trigram(token TEXT NOT NULL CHECK(length(token)=6 AND token NOT GLOB '*[^0-9a-f]*'),song_id TEXT NOT NULL REFERENCES app_song_search_document(song_id) ON DELETE CASCADE ON UPDATE CASCADE,PRIMARY KEY(token,song_id)) STRICT"},
 {id:'song-search-by-song',sql:'CREATE INDEX app_song_search_by_song ON app_song_search_trigram(song_id,token)'},
 {id:'song-search-created',sql:'CREATE TRIGGER app_song_search_created AFTER INSERT ON public__song BEGIN INSERT INTO app_song_search_document(song_id,trigram_count)VALUES(NEW.id,NULL);END'},
 {id:'song-search-title',sql:'CREATE TRIGGER app_song_search_title AFTER UPDATE OF canonical_title ON public__song WHEN OLD.canonical_title IS NOT NEW.canonical_title BEGIN UPDATE app_song_search_document SET trigram_count=NULL WHERE song_id=NEW.id;END'},
 {id:'song-search-count',sql:"CREATE TRIGGER app_song_search_count BEFORE UPDATE OF trigram_count ON app_song_search_document WHEN NEW.trigram_count IS NOT NULL BEGIN SELECT CASE WHEN NEW.trigram_count<>(SELECT count(*) FROM app_song_search_trigram WHERE song_id=NEW.song_id) THEN RAISE(ABORT,'song search count mismatch') END;END"},
 {id:'song-search-document-delete',sql:"CREATE TRIGGER app_song_search_document_delete BEFORE DELETE ON app_song_search_document WHEN EXISTS(SELECT 1 FROM public__song WHERE id=OLD.song_id) BEGIN SELECT RAISE(ABORT,'song search document required');END"},
 ...['INSERT','DELETE','UPDATE'].map((event,i)=>({id:'song-search-posting-dirty-'+i,sql:`CREATE TRIGGER app_song_search_posting_dirty_${i} AFTER ${event} ON app_song_search_trigram BEGIN UPDATE app_song_search_document SET trigram_count=NULL WHERE song_id IN(${event==='UPDATE'?'OLD.song_id,NEW.song_id':event==='DELETE'?'OLD.song_id':'NEW.song_id'}) AND trigram_count IS NOT NULL;END`})),
];

import type {AnyD1Database} from 'drizzle-orm/d1';
import {createD1Db,song,songTag,performance,eq,asc,sql,withD1YouTubeCommit,prepareSongSearch,SONG_SEARCH_COMMAND_BYTES} from '@tsukimi/db/d1';
import {currentQueryAbortSignal} from '@tsukimi/db';
import type {AdminSongStore,SongUpdate} from './admin-song-store';
const utf8=new TextEncoder(),decoder=new TextDecoder();
function identity(v:string) {if(typeof v!=='string'||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v))throw Error('Invalid admin song identity');return v.toLowerCase();}
function text(v:string) {if(typeof v!=='string'||v.includes('\0'))throw Error('Invalid song text');return decoder.decode(utf8.encode(v));}
function bound(v:unknown) {if(utf8.encode(JSON.stringify(v)).byteLength>65536)throw Error('Admin song input exceeds64KiB');}
function stamp(v:Date) {if(!(v instanceof Date)||!Number.isFinite(v.valueOf()))throw Error('Invalid song timestamp');return v.toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');}
function count(v:unknown) {if(typeof v!=='number'||!Number.isSafeInteger(v)||v<0||v>2147483647)throw Error('Invalid source song count');return v;}
/** Named atomic D1 operations; no interactive transaction, pre-read gap or replay. */
export function createD1AdminSongStore(binding:Pick<AnyD1Database,'prepare'|'batch'>):AdminSongStore {
 createD1Db(binding as AnyD1Database);
 const statement=(query:string,values:(string|number|null)[]=[])=>binding.prepare(query).bind(...values);
 const run=<T>(work:()=>Promise<T>)=>withD1YouTubeCommit(5000,work,currentQueryAbortSignal());
 async function batch(statements:Parameters<typeof binding.batch>[0],caps:number[],readOnly=false) {
  const rows=await binding.batch(statements);
  if(!Array.isArray(rows)||rows.length!==caps.length||utf8.encode(JSON.stringify(rows)).byteLength>(readOnly?2097152:131072)||rows.some((r,i)=>r?.success!==true||!Array.isArray(r.results)||r.results.length>caps[i]!||!Number.isSafeInteger(r.meta?.rows_read)||r.meta.rows_read<0||!Number.isSafeInteger(r.meta?.rows_written)||r.meta.rows_written<0||(readOnly&&r.meta.rows_written!==0)))throw Error('Invalid or over-bound admin song receipt');
  return rows;
 }
 return {
  async update(songId:string,input:SongUpdate,now:Date) {
   songId=identity(songId);bound(input);
   if(!Array.isArray(input.tags)||input.tags.length>50||typeof input.isVspoOriginal!=='boolean'||!['cover','original','group_release'].includes(input.songType)||input.releaseYear!==null&&(!Number.isInteger(input.releaseYear)||input.releaseYear<1900||input.releaseYear>2100))throw Error('Invalid song update');
   const tags=JSON.stringify(input.tags.map(text)),optional=(v:string|null)=>v===null?null:text(v);
   const searchPlan=prepareSongSearch([{id:songId,title:text(input.canonicalTitle)}]);
   if(searchPlan.requestBytes+2*utf8.encode(JSON.stringify(input)).length+16384>SONG_SEARCH_COMMAND_BYTES)throw Error('Admin song-index command byte bound');
   const rows=await run(()=>batch([
    statement('UPDATE public__song SET canonical_title=?,romanized_title=?,original_artist=?,song_type=?,release_year=?,language=?,is_vspo_original=?,notes=?,updated_at=? WHERE id=? RETURNING id',
     [text(input.canonicalTitle),optional(input.romanizedTitle),input.isVspoOriginal?null:optional(input.originalArtist),input.songType,input.releaseYear,optional(input.language),Number(input.isVspoOriginal),optional(input.notes),stamp(now),songId]),
    statement('DELETE FROM public__song_tag WHERE song_id=?',[songId]),
    statement('INSERT INTO public__song_tag(song_id,tag) SELECT ?,value FROM json_each(?) WHERE EXISTS(SELECT 1 FROM public__song WHERE id=?)',[songId,tags,songId]),
    ...searchPlan.statements.map(s=>statement(s.sql,s.params)),
   ],[1,0,0,0,0,0,1]));return rows[0]!.results.length===1;
  },
  async merge(fromSongId:string,toSongId:string) {
   fromSongId=identity(fromSongId);toSongId=identity(toSongId);bound([fromSongId,toSongId]);
   // Every write uses this same guard. A failed guard leaves all inputs intact;
   // during success source counts only decrease and both songs exist until the
   // final DELETE. Normalized identical UUIDs cannot satisfy the two-row gate.
   const gate=`(SELECT COUNT(*) FROM public__song WHERE id IN (?,?))=2
    AND (SELECT COUNT(*) FROM public__performance WHERE song_id=?)<=10000
    AND (SELECT COUNT(*) FROM public__song_tag WHERE song_id=?)<=10000`;
   const guards=[fromSongId,toSongId,fromSongId,fromSongId];
   const rows=await run(()=>batch([
    statement('SELECT (SELECT COUNT(*) FROM public__song WHERE id IN (?,?)) n,(SELECT COUNT(*) FROM public__performance WHERE song_id=?) performances,(SELECT COUNT(*) FROM public__song_tag WHERE song_id=?) tags',guards),
    statement(`INSERT INTO public__song_tag(song_id,tag) SELECT ?,tag FROM public__song_tag WHERE song_id=? AND ${gate} ON CONFLICT DO NOTHING`,[toSongId,fromSongId,...guards]),
    statement(`UPDATE public__performance SET song_id=?,updated_at=? WHERE song_id=? AND ${gate}`,[toSongId,stamp(new Date()),fromSongId,...guards]),
    statement(`DELETE FROM public__song_tag WHERE song_id=? AND ${gate}`,[fromSongId,...guards]),
    statement(`DELETE FROM public__song WHERE id=? AND ${gate}`,[fromSongId,...guards]),
   ],[1,0,0,0,0]));
   const first=rows[0]!.results[0] as Record<string,unknown>|undefined;
   if(!first)throw Error('Missing song merge admission receipt');
   const n=count(first.n),performances=count(first.performances),tags=count(first.tags);
   if(n!==2)throw Error('Song not found.');
   if(performances>10000||tags>10000)throw Error('Song merge exceeds native source bound');
   return performances;
  },
  async detail(songId:string) {
   songId=identity(songId);
   const db=createD1Db({prepare:binding.prepare.bind(binding),batch:ss=>batch(ss,[1,10000,1],true)} as AnyD1Database);
   const rows=await run(()=>db.batch(
[
      db
        .select({
          id: song.id,
          canonicalTitle: song.canonicalTitle,
          romanizedTitle: song.romanizedTitle,
          originalArtist: song.originalArtist,
          songType: song.songType,
          releaseYear: song.releaseYear,
          language: song.language,
          isVspoOriginal: song.isVspoOriginal,
          notes: song.notes,
          updatedAt: song.updatedAt,
        })
        .from(song)
        .where(eq(song.id, songId))
        .limit(1),
      db
        .select({ tag: songTag.tag })
        .from(songTag)
        .where(eq(songTag.songId, songId))
        .orderBy(asc(songTag.tag)).limit(10001),
      db
        .select({ n: sql<number>`count(*)` })
        .from(performance)
        .where(eq(performance.songId, songId)),
    ]   ));
   if(rows[2][0])count(rows[2][0].n);
   return rows;
  },
 };
}

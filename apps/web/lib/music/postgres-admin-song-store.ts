import {getDb,song,songTag,performance,eq,inArray,asc,sql,type DB} from '@tsukimi/db';
import type {SongUpdate} from './admin-song-store';
/** Original PostgreSQL transactions; authorization and invalidations stay in callers. */
export function createPostgresAdminSongStore(db:DB=getDb()) {
 return {
  async update(songId:string,input:SongUpdate,now:Date) {return db.transaction(async (tx) => {
      const rows = await tx
        .update(song)
        .set({
          canonicalTitle: input.canonicalTitle,
          romanizedTitle: input.romanizedTitle,
          originalArtist: input.isVspoOriginal ? null : input.originalArtist,
          songType: input.songType,
          releaseYear: input.releaseYear,
          language: input.language,
          isVspoOriginal: input.isVspoOriginal,
          notes: input.notes,
          updatedAt: now,
        })
        .where(eq(song.id, songId))
        .returning({ id: song.id });

      if (!rows[0]) return false;

      await tx.delete(songTag).where(eq(songTag.songId, songId));
      if (input.tags.length > 0) {
        await tx.insert(songTag).values(
          input.tags.map((tag) => ({
            songId,
            tag,
          })),
        );
      }
      return true;
    });},
  async merge(fromSongId:string,toSongId:string) {return db.transaction(async (tx) => {
      const rows = await tx
        .select({ id: song.id })
        .from(song)
        .where(inArray(song.id, [fromSongId, toSongId]));
      if (rows.length !== 2) throw new Error('Song not found.');

      const sourceTags = await tx
        .select({ tag: songTag.tag })
        .from(songTag)
        .where(eq(songTag.songId, fromSongId));
      if (sourceTags.length > 0) {
        await tx
          .insert(songTag)
          .values(sourceTags.map((row) => ({ songId: toSongId, tag: row.tag })))
          .onConflictDoNothing();
      }

      const updated = await tx
        .update(performance)
        .set({ songId: toSongId, updatedAt: new Date() })
        .where(eq(performance.songId, fromSongId))
        .returning({ id: performance.id });

      await tx.delete(songTag).where(eq(songTag.songId, fromSongId));
      await tx.delete(song).where(eq(song.id, fromSongId));
      return updated.length;
    });},
  async detail(songId:string) {return Promise.all([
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
        .orderBy(asc(songTag.tag)),
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(performance)
        .where(eq(performance.songId, songId)),
    ]);},
 };
}

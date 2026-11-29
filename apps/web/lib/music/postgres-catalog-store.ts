import {getDb,song,performance,channel,eq,and,desc,asc,sql,inArray,type DB} from '@tsukimi/db';
const PAGE_SIZE=48;
/** Source queries; caller owns cache, relevance matching and display policy. */
export function createPostgresSongCatalogStore(db:DB=getDb()) {
 return {
  async index() {return db
        .select({
          id: song.id,
          title: song.canonicalTitle,
          artist: song.originalArtist,
          songType: song.songType,
          isVspoOriginal: song.isVspoOriginal,
          performanceCount: sql<number>`count(${performance.id})::int`,
        })
        .from(song)
        // INNER JOIN + the approved/active filter is the same visibility rule
        // `listSongsForBrowse` uses, so a search hit always lands on a page
        // with something on it.
        .innerJoin(performance, eq(performance.songId, song.id))
        .where(and(eq(performance.reviewStatus, 'approved'), eq(performance.isActive, true)))
        .groupBy(song.id)
        .orderBy(desc(sql`count(${performance.id})`), asc(song.canonicalTitle), asc(song.id));},
  async matched(ids:string[]) {return db
      .select({
        id: song.id,
        canonicalTitle: song.canonicalTitle,
        romanizedTitle: song.romanizedTitle,
        originalArtist: song.originalArtist,
        songType: song.songType,
        releaseYear: song.releaseYear,
        isVspoOriginal: song.isVspoOriginal,
        performanceCount: sql<number>`count(${performance.id})::int`,
        firstReleasedAt: sql<Date | null>`min(${performance.releasedAt})`,
      })
      .from(song)
      .innerJoin(performance, eq(performance.songId, song.id))
      .where(and(...[eq(performance.reviewStatus, 'approved'),eq(performance.isActive, true)],inArray(song.id,ids)))
      .groupBy(song.id);},
  async browse(offset:number) {return Promise.all([
      db
        .select({
          id: song.id,
          canonicalTitle: song.canonicalTitle,
          romanizedTitle: song.romanizedTitle,
          originalArtist: song.originalArtist,
          songType: song.songType,
          releaseYear: song.releaseYear,
          isVspoOriginal: song.isVspoOriginal,
          performanceCount: sql<number>`count(${performance.id})::int`,
          firstReleasedAt: sql<Date | null>`min(${performance.releasedAt})`,
        })
        .from(song)
        .innerJoin(performance, eq(performance.songId, song.id))
        .where(and(...[eq(performance.reviewStatus, 'approved'),eq(performance.isActive, true)]))
        .groupBy(song.id)
        .orderBy(desc(sql`count(${performance.id})`), asc(song.canonicalTitle), asc(song.id))
        .limit(PAGE_SIZE)
        .offset(offset),
      db
        .select({ n: sql<number>`count(distinct ${song.id})::int` })
        .from(song)
        .innerJoin(performance, eq(performance.songId, song.id))
        .where(and(...[eq(performance.reviewStatus, 'approved'),eq(performance.isActive, true)])),
    ]);},
  async detail(songId:string) {return db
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
      })
      .from(song)
      .where(eq(song.id, songId))
      .limit(1);},
  async performances(songId:string) {return db
      .select({
        id: performance.id,
        performanceType: performance.performanceType,
        platform: performance.platform,
        platformVideoId: performance.platformVideoId,
        titleRaw: performance.titleRaw,
        thumbnailUrl: performance.thumbnailUrl,
        releasedAt: performance.releasedAt,
        durationSeconds: performance.durationSeconds,
        channelId: channel.id,
        channelSlug: channel.slug,
        channelDisplayName: channel.displayName,
        channelAvatarUrl: channel.avatarUrl,
      })
      .from(performance)
      .innerJoin(channel, eq(channel.id, performance.primaryChannelId))
      .where(
        and(
          eq(performance.songId, songId),
          eq(performance.reviewStatus, 'approved'),
          eq(performance.isActive, true),
        ),
      )
      .orderBy(desc(performance.releasedAt));},
 };
}

import { clipVideo, clipChannel, sql, or } from '@tsukimi/db';
import type { SQL } from 'drizzle-orm';
import { expandAliasesToTeams } from '@/lib/groups';

/** Preserve scan plans for short terms and known broad agency aliases. */
export function usesClipMatchBranches(q: string): boolean {
  return Array.from(q).length >= 3 && expandAliasesToTeams(q).teamKeys.length === 0;
}

export function clipMatchPredicate(q: string, like: string, channelIds: string[]): SQL {
  // Bind UUIDs individually: Drizzle does not encode a JS array as uuid[].
  const ids = sql.join(channelIds.map(id => sql`${id}::uuid`), sql`, `);
  if (!usesClipMatchBranches(q)) {
    return or(
      sql`${clipVideo.title} ILIKE ${like}`,
      sql`${clipVideo.title} % ${q}`,
      sql`${clipChannel.displayName} ILIKE ${like}`,
      channelIds.length ? sql`EXISTS (SELECT 1 FROM clip_video_talent t
        WHERE t.clip_video_id=${clipVideo.id} AND t.channel_id IN (${ids}))` : undefined,
    )!;
  }
  const branches = [
    sql`SELECT v.id FROM clip_video v WHERE v.title ILIKE ${like} OR v.title % ${q}`,
    sql`SELECT v.id FROM clip_video v JOIN clip_channel c ON c.id=v.clip_channel_id
      WHERE c.display_name ILIKE ${like}`,
  ];
  if (channelIds.length) branches.push(sql`SELECT t.clip_video_id FROM clip_video_talent t
    WHERE t.channel_id IN (${ids})`);
  // Separate title matching from joined-table predicates so PostgreSQL can use
  // the existing trigram index. Deduplicate before paging/counting; visibility
  // is applied by the caller after all match branches have been combined.
  return sql`${clipVideo.id} IN (${sql.join(branches, sql` UNION `)})`;
}

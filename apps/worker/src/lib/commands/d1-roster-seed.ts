import { channel, channelPlatformLink, createD1Db, sql } from '@tsukimi/db/d1';
import type { AnyD1Database } from 'drizzle-orm/d1';
import { utf8Bytes, uuid, writeBatch, type CommandBinding } from './d1-receipt';
import type { RosterLink, RosterMemberRow, RosterSeedStore } from './roster-seed-store';

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
type Params = Array<string | number | null>;

function text(value: unknown, max: number, nullable = false): void {
  if (value === null && nullable) return;
  if (typeof value !== 'string' || value.includes('\0') || utf8Bytes(value) > max) throw new Error('Invalid roster seed text');
}
function assertLink(link: RosterLink): void {
  if (link?.platform !== 'youtube' && link?.platform !== 'twitch') throw new Error('Invalid roster link platform');
  text(link.platformChannelId, 256); text(link.handle, 256, true);
  if (!link.platformChannelId) throw new Error('Invalid roster link');
}

/** Native storage for `seed-vspo`. Construction performs no I/O. */
export function createD1RosterSeedStore(binding: CommandBinding): RosterSeedStore {
  if (!binding || typeof binding.prepare !== 'function' || typeof binding.batch !== 'function') throw new Error('Invalid roster seed store configuration');
  const db = createD1Db(binding as AnyD1Database);

  // The PostgreSQL seed looks a link up by (platform, platform_channel_id) and
  // either refreshes a non-empty handle or inserts. An existing link keeps the
  // channel it already points at. `candidate` is a fresh id: it comes back
  // from RETURNING only when this statement inserted the row.
  const linkStatement = (candidate: string, channelId: ReturnType<typeof sql> | string, link: RosterLink) => db
    .insert(channelPlatformLink)
    .values({ id: candidate, channelId: channelId as string, platform: link.platform, platformChannelId: link.platformChannelId, platformHandle: link.handle })
    .onConflictDoUpdate({
      target: [channelPlatformLink.platform, channelPlatformLink.platformChannelId],
      set: { platformHandle: link.handle ? link.handle : sql`${channelPlatformLink.platformHandle}` },
    })
    .returning({ id: channelPlatformLink.id })
    .toSQL();
  const returnedId = (rows: Array<Record<string, unknown>>): string => {
    if (rows.length !== 1) throw new Error('Unknown roster seed acknowledgement; do not retry');
    return uuid(rows[0]!.id);
  };

  return {
    rosterSeedStorage: 'd1',
    async upsertMember(member, youtube) {
      if (!SLUG.test(member.slug) || member.slug.length > 128 || (member.country !== 'JP' && member.country !== 'EN')
        || !(member.updatedAt instanceof Date) || (member.mediaRefreshedAt !== null && !(member.mediaRefreshedAt instanceof Date))) throw new Error('Invalid roster member');
      text(member.displayName, 1024); text(member.description, 65536, true); text(member.avatarUrl, 4096, true); text(member.bannerUrl, 4096, true);
      for (const value of [member.accentColor, member.debutDate, member.birthday]) text(value, 64);
      for (const value of [member.generation, member.legacyTeam, member.xHandle, member.subXHandle, member.fanmark]) text(value, 256, true);
      for (const list of [member.signatureGames, member.aliases]) if (list !== null && (!Array.isArray(list) || list.length > 64 || list.some((v) => typeof v !== 'string' || utf8Bytes(v) > 256))) throw new Error('Invalid roster member list');
      assertLink(youtube);
      if (youtube.platform !== 'youtube') throw new Error('Invalid roster member link');

      const fields = {
        accentColor: member.accentColor, generation: member.generation, legacyTeam: member.legacyTeam,
        debutDate: member.debutDate, birthday: member.birthday, xHandle: member.xHandle, subXHandle: member.subXHandle,
        fanmark: member.fanmark, signatureGames: member.signatureGames, aliases: member.aliases,
      };
      const candidate = crypto.randomUUID(), linkCandidate = crypto.randomUUID();
      // Insert branch = the source's INSERT (created_at/updated_at/is_active
      // take their defaults). Update branch = the source's UPDATE: avatar and
      // media_refreshed_at are left alone unless the resolve produced a value.
      const upsert = db.insert(channel).values({
        id: candidate, slug: member.slug, displayName: member.displayName, description: member.description,
        country: member.country, primaryPlatform: 'youtube', avatarUrl: member.avatarUrl, bannerUrl: member.bannerUrl,
        ...(member.mediaRefreshedAt ? { mediaRefreshedAt: member.mediaRefreshedAt } : {}),
        reviewStatus: 'approved', ...fields,
      }).onConflictDoUpdate({
        target: channel.slug,
        set: {
          displayName: member.displayName, description: member.description,
          ...(member.avatarUrl ? { avatarUrl: member.avatarUrl } : {}),
          bannerUrl: member.bannerUrl,
          ...(member.mediaRefreshedAt ? { mediaRefreshedAt: member.mediaRefreshedAt } : {}),
          country: member.country, primaryPlatform: 'youtube', reviewStatus: 'approved', isActive: true,
          ...fields, updatedAt: member.updatedAt,
        },
      }).returning({ id: channel.id }).toSQL();
      const link = linkStatement(linkCandidate, sql`(SELECT id FROM public__channel WHERE slug=${member.slug})`, youtube);
      if (utf8Bytes(JSON.stringify([upsert.params, link.params])) > 262144) throw new Error('Roster member exceeds its byte bound');
      const [channelResult, linkResult] = await writeBatch(binding, [
        { sql: upsert.sql, params: upsert.params as Params, maxRows: 1 },
        { sql: link.sql, params: link.params as Params, maxRows: 1 },
      ]);
      const channelId = returnedId(channelResult!.results);
      returnedId(linkResult!.results);
      return { channelId, created: channelId === candidate };
    },
    async upsertLink(channelId, link) {
      uuid(channelId); assertLink(link);
      const candidate = crypto.randomUUID();
      const statement = linkStatement(candidate, channelId, link);
      const [result] = await writeBatch(binding, [{ sql: statement.sql, params: statement.params as Params, maxRows: 1 }]);
      return returnedId(result!.results) === candidate;
    },
  };
}

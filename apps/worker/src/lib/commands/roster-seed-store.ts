import type { Platform } from '@tsukimi/db';

/** One roster member's channel row, as the seed resolved it. */
export interface RosterMemberRow {
  slug: string;
  displayName: string;
  description: string | null;
  country: 'JP' | 'EN';
  /** Written on insert; on an existing row only when non-empty. */
  avatarUrl: string | null;
  bannerUrl: string | null;
  /** Written only when the resolve produced usable media. */
  mediaRefreshedAt: Date | null;
  accentColor: string;
  generation: string | null;
  legacyTeam: string | null;
  debutDate: string;
  birthday: string;
  xHandle: string | null;
  subXHandle: string | null;
  fanmark: string | null;
  signatureGames: string[] | null;
  aliases: string[] | null;
  updatedAt: Date;
}
export interface RosterLink {
  platform: Platform;
  platformChannelId: string;
  handle: string | null;
}

/**
 * Native storage for `seed-vspo`. Each call is one atomic D1 batch. A failed
 * or unacknowledged call throws and is never repeated by the store.
 */
export interface RosterSeedStore {
  rosterSeedStorage: 'd1';
  /** Insert or refresh the member's channel (matched by slug) together with
   * its YouTube platform link. `created` is true when the channel is new. */
  upsertMember(member: RosterMemberRow, youtube: RosterLink): Promise<{ channelId: string; created: boolean }>;
  /** Insert a platform link, or refresh the handle of the existing one.
   * Returns true when the link is new. */
  upsertLink(channelId: string, link: RosterLink): Promise<boolean>;
}

export function assertRosterSeedStore(store: RosterSeedStore): void {
  if (store?.rosterSeedStorage !== 'd1'
    || ['upsertMember', 'upsertLink'].some((key) => typeof (store as unknown as Record<string, unknown>)[key] !== 'function')) {
    throw new Error('A complete roster seed store is required');
  }
}

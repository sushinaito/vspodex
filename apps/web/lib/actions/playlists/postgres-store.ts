import { z } from 'zod';
import {
  and,
  asc,
  eq,
  getDb,
  inArray,
  sql,
  userPlaylist,
  userPlaylistItem,
  type DB,
  type UserPlaylistImportSource,
  type UserPlaylistRepeatMode,
  type UserPlaylistType,
} from '@tsukimi/db';
import type { PlaylistImportResult } from '@/lib/playlists/types';
import type { ActionResult } from '../kernel';
import { actionError } from '@/lib/action-error';

export const PlaylistNameSchema = z.string().trim().min(1).max(48);
export const PlaylistDescriptionSchema = z.string().trim().max(280).nullable();
export const UuidSchema = z.string().uuid();
export const RepeatModeSchema = z.enum(['off', 'all', 'one']);
export const PlaylistVisibilitySchema = z.enum(['private', 'unlisted']);
export const PlaylistTypeSchema = z.enum(['stream', 'music']);
export const ShareTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{22,64}$/);
export const MAX_MUSIC_PLAYLIST_ITEMS = 200;
export const MAX_STREAM_PLAYLIST_ITEMS = 50;
export const MAX_PLAYLISTS_PER_TYPE = 50;
export const MAX_MUSIC_PLAYLISTS_PER_USER = MAX_PLAYLISTS_PER_TYPE;
type PlaylistDb = Pick<DB, 'select' | 'insert' | 'update' | 'execute'>;

/** All allocating paths share this transaction-scoped lock, including imports.
 * A separate statement ensures subsequent reads see the last committed writer.
 */
export async function withPlaylistWrite<T>(userId: string, write: (db: PlaylistDb) => Promise<ActionResult<T>>): Promise<ActionResult<T>> {
  try {
    return await getDb().transaction(async (tx) => {
      const locks = await tx.execute(sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${`playlist:${userId}`}, 0)) AS acquired`);
      if (!locks[0]?.acquired) return { ok: false, error: actionError('actionError.playlistBusy') };
      return write(tx);
    });
  } catch {
    return { ok: false, error: actionError('actionError.playlistSaveFailed') };
  }
}

export async function createBoundedPlaylist(userId: string, playlistType: UserPlaylistType, name: string): Promise<ActionResult<string>> {
  return withPlaylistWrite(userId, async (db) => {
    const existing = await findPlaylistIdByName(userId, playlistType, name, db);
    if (existing) return { ok: true, data: existing };
    const rows = await db.select({ n: sql<number>`COUNT(*)::int`, max: sql<number | null>`MAX(${userPlaylist.displayOrder})` })
      .from(userPlaylist).where(and(eq(userPlaylist.userId, userId), eq(userPlaylist.playlistType, playlistType)));
    if ((rows[0]?.n ?? 0) >= MAX_PLAYLISTS_PER_TYPE) return { ok: false, error: actionError('actionError.playlistLimit', { max: MAX_PLAYLISTS_PER_TYPE }) };
    const created = await db.insert(userPlaylist).values({ userId, playlistType, name, displayOrder: (rows[0]?.max ?? -1) + 1 })
      .onConflictDoNothing().returning({ id: userPlaylist.id });
    const id = created[0]?.id ?? await findPlaylistIdByName(userId, playlistType, name, db);
    return id ? { ok: true, data: id } : { ok: false, error: actionError('actionError.playlistSaveFailed') };
  });
}

export async function addBoundedPlaylistItem(userId: string, playlistId: string, playlistType: UserPlaylistType, itemId: string): Promise<ActionResult<null>> {
  return withPlaylistWrite(userId, async (db) => {
    if (!await getOwnedPlaylist(userId, playlistId, playlistType, db)) return { ok: false, error: actionError('actionError.playlistNotFound') };
    const existing = await existingPlaylistTargetIds(playlistId, playlistType, [itemId], db);
    if (existing.has(itemId)) return { ok: true, data: null };
    const counts = await db.select({ n: sql<number>`COUNT(*)::int` }).from(userPlaylistItem).where(eq(userPlaylistItem.playlistId, playlistId));
    const cap = maxItemsForType(playlistType);
    if ((counts[0]?.n ?? 0) >= cap) return { ok: false, error: actionError('actionError.playlistFull', { max: cap }) };
    const displayOrder = await nextItemOrder(playlistId, db);
    await db.insert(userPlaylistItem).values(playlistType === 'music'
      ? { playlistId, performanceId: itemId, displayOrder }
      : { playlistId, streamId: itemId, displayOrder }).onConflictDoNothing();
    return { ok: true, data: null };
  });
}

export async function ensureDefaultPlaylist(userId: string, playlistType: UserPlaylistType, name: string) {
  const existing = await findFirstPlaylist(userId, playlistType);
  if (existing) return existing;
  const created = await withPlaylistWrite(userId, async (db) => {
    const raced = await findFirstPlaylist(userId, playlistType, db);
    if (raced) return { ok: true, data: raced.id };
    const rows = await db.insert(userPlaylist).values({ userId, playlistType, name, displayOrder: 0 })
      .onConflictDoNothing().returning({ id: userPlaylist.id });
    const id = rows[0]?.id ?? await findPlaylistIdByName(userId, playlistType, name, db);
    return id ? { ok: true, data: id } : { ok: false, error: actionError('actionError.playlistSaveFailed') };
  });
  return created.ok ? findFirstPlaylist(userId, playlistType) : null;
}

export async function findFirstPlaylist(userId: string, playlistType: UserPlaylistType, db: PlaylistDb = getDb()) {
  const rows = await db
    .select({
      id: userPlaylist.id,
      name: userPlaylist.name,
      shareToken: userPlaylist.shareToken,
      repeatMode: userPlaylist.repeatMode,
      shuffleEnabled: userPlaylist.shuffleEnabled,
    })
    .from(userPlaylist)
    .where(and(eq(userPlaylist.userId, userId), eq(userPlaylist.playlistType, playlistType)))
    .orderBy(asc(userPlaylist.displayOrder), asc(userPlaylist.createdAt))
    .limit(1);
  return rows[0] ?? null;
}

export async function findPlaylistIdByName(userId: string, playlistType: UserPlaylistType, name: string, db: PlaylistDb = getDb()) {
  const rows = await db
    .select({ id: userPlaylist.id })
    .from(userPlaylist)
    .where(and(eq(userPlaylist.userId, userId), eq(userPlaylist.playlistType, playlistType), eq(userPlaylist.name, name)))
    .limit(1);
  return rows[0]?.id ?? null;
}

export async function getOwnedPlaylist(userId: string, playlistId: string, playlistType: UserPlaylistType, db: PlaylistDb = getDb()) {
  const rows = await db
    .select({
      id: userPlaylist.id,
      name: userPlaylist.name,
      shareToken: userPlaylist.shareToken,
      repeatMode: userPlaylist.repeatMode,
      shuffleEnabled: userPlaylist.shuffleEnabled,
    })
    .from(userPlaylist)
    .where(and(eq(userPlaylist.id, playlistId), eq(userPlaylist.userId, userId), eq(userPlaylist.playlistType, playlistType)))
    .limit(1);
  return rows[0] ?? null;
}

export async function nextItemOrder(playlistId: string, db: PlaylistDb = getDb()): Promise<number> {
  const rows = await db
    .select({ max: sql<number | null>`MAX(${userPlaylistItem.displayOrder})` })
    .from(userPlaylistItem)
    .where(eq(userPlaylistItem.playlistId, playlistId));
  return (rows[0]?.max ?? -1) + 1;
}

export async function updateItemOrder(
  playlistId: string,
  targetColumn: 'stream_id' | 'performance_id',
  orderedIds: string[],
) {
  const cases = sql.join(
    orderedIds.map((id, index) => sql`when ${sql.identifier(targetColumn)} = ${id} then ${index}`),
    sql.raw(' '),
  );
  await getDb()
    .update(userPlaylistItem)
    .set({ displayOrder: sql`case ${cases} else ${userPlaylistItem.displayOrder} end` })
    .where(and(eq(userPlaylistItem.playlistId, playlistId), inArray(targetColumn === 'stream_id' ? userPlaylistItem.streamId : userPlaylistItem.performanceId, orderedIds)));
}

/**
 * Shared tail of every playlist import path. Returns ActionResult rather than
 * throwing so its per-user caps reach the user: each caller is a server action
 * whose client awaits an ActionResult, and a throw crosses the action boundary
 * as a rejected promise — the import buttons' `setPending(false)` never runs,
 * so the button stays disabled forever and the error span never renders. The
 * result type also makes the compiler force every caller to narrow, which a
 * bare `throw` could not.
 */
export async function importResolvedPlaylist(
  userId: string,
  input: {
    playlistType: UserPlaylistType;
    name: string;
    description: string | null;
    repeatMode: UserPlaylistRepeatMode;
    shuffleEnabled: boolean;
    importSource: UserPlaylistImportSource;
    target: { mode: 'new' | 'append'; playlistId?: string };
    itemIds: string[];
  },
): Promise<ActionResult<PlaylistImportResult>> {
  return withPlaylistWrite(userId, async (db) => {
    const maxItems = maxItemsForType(input.playlistType);
    const uniqueItemIds = Array.from(new Set(input.itemIds)).slice(0, maxItems);
    const initialUniqueCount = uniqueItemIds.length;
    let playlistId = '';
    let playlistName = input.name;
    let startOrder = 0;
    let appendSkipped = 0;

    if (input.target.mode === 'append') {
      if (!input.target.playlistId) return { ok: false, error: actionError('actionError.playlistNotFound') };
      const owned = await getOwnedPlaylist(userId, input.target.playlistId, input.playlistType, db);
      if (!owned) return { ok: false, error: actionError('actionError.playlistNotFound') };
      if (owned) {
        playlistId = owned.id;
        playlistName = owned.name;
        startOrder = await nextItemOrder(owned.id, db);
        const existing = await existingPlaylistTargetIds(owned.id, input.playlistType, uniqueItemIds, db);
        appendSkipped = existing.size;
        for (let i = uniqueItemIds.length - 1; i >= 0; i -= 1) {
          if (existing.has(uniqueItemIds[i]!)) uniqueItemIds.splice(i, 1);
        }
        const counts = await db.select({ n: sql<number>`COUNT(*)::int` }).from(userPlaylistItem).where(eq(userPlaylistItem.playlistId, owned.id));
        const available = Math.max(0, maxItems - (counts[0]?.n ?? 0));
        appendSkipped += Math.max(0, uniqueItemIds.length - available);
        uniqueItemIds.splice(available);
      }
    }

    if (!playlistId) {
      const maxRows = await db
        .select({
          max: sql<number | null>`MAX(${userPlaylist.displayOrder})`,
          n: sql<number>`COUNT(*)::int`,
        })
        .from(userPlaylist)
        .where(and(eq(userPlaylist.userId, userId), eq(userPlaylist.playlistType, input.playlistType)));
      // Every import source shares the same cap as manual creation.
      if ((maxRows[0]?.n ?? 0) >= MAX_PLAYLISTS_PER_TYPE) {
        return { ok: false, error: actionError('actionError.playlistLimit', { max: MAX_MUSIC_PLAYLISTS_PER_USER }) };
      }
      playlistName = await uniquePlaylistName(userId, input.playlistType, input.name, db);
      const rows = await db
        .insert(userPlaylist)
        .values({
          userId,
          playlistType: input.playlistType,
          name: playlistName,
          description: input.description,
          repeatMode: input.repeatMode,
          shuffleEnabled: input.shuffleEnabled,
          importSource: input.importSource,
          displayOrder: (maxRows[0]?.max ?? -1) + 1,
        })
        .returning({ id: userPlaylist.id });
      playlistId = rows[0]!.id;
    }

    if (uniqueItemIds.length > 0) {
      const values = uniqueItemIds.map((id, index) => (
        input.playlistType === 'music'
          ? { playlistId, performanceId: id, displayOrder: startOrder + index }
          : { playlistId, streamId: id, displayOrder: startOrder + index }
      ));
      await db.insert(userPlaylistItem).values(values).onConflictDoNothing();
    }

    return {
      ok: true,
      data: {
        playlistId,
        name: playlistName,
        imported: uniqueItemIds.length,
        skipped: input.itemIds.length - initialUniqueCount + appendSkipped,
      },
    };
  });
}

export function maxItemsForType(playlistType: UserPlaylistType): number {
  return playlistType === 'music' ? MAX_MUSIC_PLAYLIST_ITEMS : MAX_STREAM_PLAYLIST_ITEMS;
}

async function existingPlaylistTargetIds(
  playlistId: string,
  playlistType: UserPlaylistType,
  itemIds: string[],
  db: PlaylistDb = getDb(),
): Promise<Set<string>> {
  if (itemIds.length === 0) return new Set();
  const column = playlistType === 'music' ? userPlaylistItem.performanceId : userPlaylistItem.streamId;
  const rows = await db
    .select({ id: column })
    .from(userPlaylistItem)
    .where(and(eq(userPlaylistItem.playlistId, playlistId), inArray(column, itemIds)));
  return new Set(rows.map((row) => row.id).filter((id): id is string => id != null));
}

async function uniquePlaylistName(
  userId: string,
  playlistType: UserPlaylistType,
  desiredName: string,
  db: PlaylistDb = getDb(),
): Promise<string> {
  const base = normalizePlaylistNameForDb(desiredName);
  const rows = await db
    .select({ name: userPlaylist.name })
    .from(userPlaylist)
    .where(and(eq(userPlaylist.userId, userId), eq(userPlaylist.playlistType, playlistType)));
  const existing = new Set(rows.map((row) => row.name));
  if (!existing.has(base)) return base;
  for (let n = 2; n < 100; n += 1) {
    const suffix = ` (${n})`;
    const candidate = `${base.slice(0, 48 - suffix.length)}${suffix}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `${base.slice(0, 39)} ${Date.now().toString(36).slice(-8)}`;
}

function normalizePlaylistNameForDb(name: string): string {
  const trimmed = name.trim().replace(/\s+/g, ' ');
  return (trimmed || 'Imported playlist').slice(0, 48);
}

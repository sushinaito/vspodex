'use server';

/**
 * User-scoped mutations on clips: favourite, block, and block-clipper.
 *
 * Every action re-reads the session server-side and scopes its WHERE clause to
 * `session.profile.id`, so a forged id from another account is a no-op rather
 * than a cross-user write — same shape as lib/actions/favorites.ts.
 */
import { revalidatePublicPath } from '@/lib/cache/revalidate-public';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import {
  getDb,
  clipVideo,
  clipChannel,
  userClipFavorite,
  userClipBlock,
  userClipChannelBlock,
  eq,
  and,
  sql,
} from '@tsukimi/db';
import { getSession } from '@/lib/auth/session';
import {getNativeWebStore} from '@/lib/db/native-web-context';
import {createD1PrivateClipStore} from '@/lib/clips/d1-private-store';
import { favoriteClipCondition, getUserClipState, type UserClipState } from '@/lib/clips/queries';
import { actionError } from '@/lib/action-error';
import { consume } from '@/lib/security/rate-limit';
import { requireProfile } from './kernel';

const MAX_CLIP_FAVORITES = 2000;

function revalidateClipFavorites() {
  // Private state changes do not invalidate shared clip/stream data caches.
  revalidatePath('/[locale]/clips', 'page');
  revalidatePath('/playlist');
}

/**
 * Verify a clip id exists before writing a row that references it. Skipping
 * this turns a malformed id into an opaque FK violation; the user-facing
 * error is clearer when we check first.
 */
async function assertClipExists(clipVideoId: string) {
  const rows = await getDb()
    .select({ id: clipVideo.id })
    .from(clipVideo)
    .where(eq(clipVideo.id, clipVideoId))
    .limit(1);
  if (!rows[0]) throw new Error('Clip not found.');
}

export async function toggleClipFavoriteAction(
  clipVideoId: string,
): Promise<{ favorited: boolean }> {
  const profile = await requireProfile();
  const gate = consume(`clipfav:${profile.id}`, 60, 60 * 1000);
  if (!gate.allowed) throw new Error(actionError('actionError.rateLimited'));

  const native = getNativeWebStore(createD1PrivateClipStore);
  if (native) { const favorited = await native.toggleFavorite(profile.id, clipVideoId); revalidateClipFavorites(); return { favorited }; }

  const db = getDb();
  const existing = await db
    .select({ id: userClipFavorite.id })
    .from(userClipFavorite)
    .where(
      and(eq(userClipFavorite.userId, profile.id), eq(userClipFavorite.clipVideoId, clipVideoId)),
    )
    .limit(1);

  if (existing[0]) {
    await db.delete(userClipFavorite).where(eq(userClipFavorite.id, existing[0].id));
    revalidateClipFavorites();
    return { favorited: false };
  }

  await assertClipExists(clipVideoId);

  // Read max(displayOrder) and count in one round-trip — the count doubles as
  // the per-user ceiling check.
  const stats = await db
    .select({
      max: sql<number | null>`MAX(${userClipFavorite.displayOrder})`,
      n: sql<number>`COUNT(*)::int`,
    })
    .from(userClipFavorite)
    .where(eq(userClipFavorite.userId, profile.id));

  if ((stats[0]?.n ?? 0) >= MAX_CLIP_FAVORITES) {
    throw new Error(actionError('actionError.clipFavoriteLimit', { max: MAX_CLIP_FAVORITES }));
  }

  await db
    .insert(userClipFavorite)
    .values({
      userId: profile.id,
      clipVideoId,
      displayOrder: (stats[0]?.max ?? -1) + 1,
    })
    // A double-click races two identical inserts; the unique absorbs it.
    .onConflictDoNothing();

  revalidateClipFavorites();
  return { favorited: true };
}

/** The automatic playlist and the hearts share these rows; there is no copy to drift. */
export async function removeFavoriteClipAction(clipVideoId: string): Promise<void> {
  const profile = await requireProfile();
  z.string().uuid().parse(clipVideoId);
  if (!consume(`clipfav:${profile.id}`, 60, 60 * 1000).allowed) throw new Error(actionError('actionError.rateLimited'));
  const native = getNativeWebStore(createD1PrivateClipStore);
  if (native) { await native.removeFavorite(profile.id, clipVideoId); revalidateClipFavorites(); return; }
  await getDb().delete(userClipFavorite).where(and(
    eq(userClipFavorite.userId, profile.id), eq(userClipFavorite.clipVideoId, clipVideoId),
  ));
  revalidateClipFavorites();
}

/** Move one favorite across a page boundary too. Only changed positions are written.
 * The existing 2,000-favorite cap bounds the owner-scoped ordering operation. */
export async function moveFavoriteClipAction(clipVideoId: string, direction: 'up' | 'down'): Promise<void> {
  const profile = await requireProfile();
  z.string().uuid().parse(clipVideoId);
  z.enum(['up', 'down']).parse(direction);
  if (!consume(`clipfav:${profile.id}`, 60, 60 * 1000).allowed) throw new Error(actionError('actionError.rateLimited'));
  const native = getNativeWebStore(createD1PrivateClipStore);
  if (native) { await native.moveFavorite(profile.id, clipVideoId, direction); revalidateClipFavorites(); return; }
  const step = direction === 'up' ? -1 : 1;
  await getDb().execute(sql`
    WITH ordered AS MATERIALIZED (
      SELECT ${userClipFavorite.id} AS id, ${userClipFavorite.clipVideoId} AS clip_video_id,
        row_number() OVER (ORDER BY ${userClipFavorite.displayOrder}, ${userClipFavorite.id}) - 1 AS pos
      FROM ${userClipFavorite}
      JOIN ${clipVideo} ON ${clipVideo.id} = ${userClipFavorite.clipVideoId}
      JOIN ${clipChannel} ON ${clipChannel.id} = ${clipVideo.clipChannelId}
      WHERE ${favoriteClipCondition(profile.id)}
    ), source AS (SELECT pos FROM ordered WHERE clip_video_id = ${clipVideoId}),
    positions AS (
      SELECT o.id, CASE WHEN o.pos = s.pos THEN s.pos + ${step}
        WHEN o.pos = s.pos + ${step} THEN s.pos ELSE o.pos END AS next_order
      FROM ordered o CROSS JOIN source s
      WHERE EXISTS (SELECT 1 FROM ordered WHERE pos = s.pos + ${step})
    )
    UPDATE ${userClipFavorite} f SET display_order = p.next_order
    FROM positions p WHERE f.id = p.id AND f.user_id = ${profile.id}
      AND f.display_order IS DISTINCT FROM p.next_order
  `);
  revalidateClipFavorites();
}

/** Hide a single clip for this user. */
export async function toggleClipBlockAction(clipVideoId: string): Promise<{ blocked: boolean }> {
  const profile = await requireProfile();
  const gate = consume(`clipblock:${profile.id}`, 60, 60 * 1000);
  if (!gate.allowed) throw new Error(actionError('actionError.rateLimited'));

  const native = getNativeWebStore(createD1PrivateClipStore);
  if (native) { const blocked = await native.toggleBlock(profile.id, clipVideoId); revalidatePublicPath('/clips'); return { blocked }; }

  const db = getDb();
  const existing = await db
    .select({ id: userClipBlock.id })
    .from(userClipBlock)
    .where(and(eq(userClipBlock.userId, profile.id), eq(userClipBlock.clipVideoId, clipVideoId)))
    .limit(1);

  if (existing[0]) {
    await db.delete(userClipBlock).where(eq(userClipBlock.id, existing[0].id));
    revalidatePublicPath('/clips');
    return { blocked: false };
  }

  await assertClipExists(clipVideoId);
  await db
    .insert(userClipBlock)
    .values({ userId: profile.id, clipVideoId })
    .onConflictDoNothing();
  revalidatePublicPath('/clips');
  return { blocked: true };
}

/**
 * Hide an entire clipper channel for this user — the "I don't want anything
 * from this account" lever, which is the one people actually reach for when a
 * low-quality clip farm floods the feed.
 */
export async function toggleClipChannelBlockAction(
  clipChannelId: string,
): Promise<{ blocked: boolean }> {
  const profile = await requireProfile();
  const gate = consume(`clipchblock:${profile.id}`, 30, 60 * 1000);
  if (!gate.allowed) throw new Error(actionError('actionError.rateLimited'));

  const native = getNativeWebStore(createD1PrivateClipStore);
  if (native) { const blocked = await native.toggleChannelBlock(profile.id, clipChannelId); revalidatePublicPath('/clips'); return { blocked }; }

  const db = getDb();
  const existing = await db
    .select({ id: userClipChannelBlock.id })
    .from(userClipChannelBlock)
    .where(
      and(
        eq(userClipChannelBlock.userId, profile.id),
        eq(userClipChannelBlock.clipChannelId, clipChannelId),
      ),
    )
    .limit(1);

  if (existing[0]) {
    await db.delete(userClipChannelBlock).where(eq(userClipChannelBlock.id, existing[0].id));
    revalidatePublicPath('/clips');
    return { blocked: false };
  }

  await db
    .insert(userClipChannelBlock)
    .values({ userId: profile.id, clipChannelId })
    .onConflictDoNothing();
  revalidatePublicPath('/clips');
  return { blocked: true };
}

/**
 * The viewer's clip favourites and blocklists, for client islands on
 * CDN-cached pages.
 *
 * The channel page used to read `getSession()` + `getUserClipState()` during
 * render and pass the result into `WatchClipsList`. Once `/channel/[slug]`
 * became CDN-cached (#924) that was wrong twice over: the CDN keys on the URL
 * alone, so a signed-in viewer's HTML — their hearts, their hidden clips — was
 * stored and served to everyone, and, once the anonymous bake was warm, the
 * signed-in viewer was served THAT instead of their own state. Reading the
 * state through this action after hydration keeps the HTML identical for
 * every viewer, which is the only shape a URL-keyed cache can serve correctly.
 *
 * Returns null for anonymous viewers — a normal answer, not an error.
 */
export async function getUserClipStateAction(): Promise<UserClipState | null> {
  const session = await getSession();
  if (!session?.profile) return null;
  return getUserClipState(session.profile.id);
}

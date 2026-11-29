'use server';

import { revalidatePath } from 'next/cache';
import { revalidatePublicPath } from '@/lib/cache/revalidate-public';
import { getDb, userFavorite, eq, and, inArray, sql } from '@tsukimi/db';
import { consume } from '@/lib/security/rate-limit';
import { requireProfile } from './kernel';

const MAX_FAVORITES_PER_USER = 1000;

/**
 * What the control that fired the toggle believed it was doing. When the
 * server's row already matches, nothing changes: a control painted from a
 * stale or empty favourites set cannot unfollow by accident.
 */
export type FavoriteIntent = 'follow' | 'unfollow';

export async function toggleFavoriteAction(
  channelId: string,
  intent?: FavoriteIntent,
): Promise<{ favorited: boolean }> {
  const profile = await requireProfile();

  // 60 toggles / minute per user. Real-world ceiling is one click per channel
  // card; this catches a script holding down a key.
  const gate = consume(`fav:${profile.id}`, 60, 60 * 1000);
  if (!gate.allowed) throw new Error('操作太頻繁，請稍後再試。');

  const db = getDb();

  const existing = await db
    .select({ id: userFavorite.id })
    .from(userFavorite)
    .where(and(eq(userFavorite.userId, profile.id), eq(userFavorite.channelId, channelId)))
    .limit(1);

  if (existing[0]) {
    if (intent === 'follow') return { favorited: true };
    await db.delete(userFavorite).where(eq(userFavorite.id, existing[0].id));
    revalidatePath('/favorites');
    revalidatePublicPath('/channels');
    revalidatePublicPath('/');
    return { favorited: false };
  }

  if (intent === 'unfollow') return { favorited: false };

  // Append at the end of the user's favorite list. The MAX(displayOrder)
  // query also doubles as our per-user count check — we read both `max` and
  // `n` in one round-trip rather than issuing a separate `count(*)`.
  const maxRows = await db
    .select({
      max: sql<number | null>`MAX(${userFavorite.displayOrder})`,
      n: sql<number>`COUNT(*)::int`,
    })
    .from(userFavorite)
    .where(eq(userFavorite.userId, profile.id));
  const currentCount = maxRows[0]?.n ?? 0;
  if (currentCount >= MAX_FAVORITES_PER_USER) {
    throw new Error(`已達追蹤上限（${MAX_FAVORITES_PER_USER}）。`);
  }
  const nextOrder = (maxRows[0]?.max ?? -1) + 1;

  await db.insert(userFavorite).values({
    userId: profile.id,
    channelId,
    displayOrder: nextOrder,
  });
  revalidatePath('/favorites');
  revalidatePublicPath('/channels');
  revalidatePublicPath('/');
  return { favorited: true };
}

export async function reorderFavoritesAction(orderedIds: string[]): Promise<void> {
  const profile = await requireProfile();
  if (orderedIds.length === 0) return;
  if (!orderedIds.every((id) => typeof id === 'string' && id.length > 0)) {
    throw new Error('Invalid favorite id list.');
  }
  const db = getDb();

  // Single CASE WHEN UPDATE — one round-trip instead of N. Scoped to the
  // session user so a stale/forged id from another account is a no-op
  // rather than a cross-user write.
  const cases = sql.join(
    orderedIds.map((id, i) => sql`when ${userFavorite.id} = ${id} then ${i}`),
    sql.raw(' '),
  );
  await db
    .update(userFavorite)
    .set({ displayOrder: sql`case ${cases} end` })
    .where(
      and(
        eq(userFavorite.userId, profile.id),
        inArray(userFavorite.id, orderedIds),
      ),
    );
  revalidatePath('/favorites');
}

'use server';

import { revalidatePath } from 'next/cache';
import { revalidatePublicPath } from '@/lib/cache/revalidate-public';
import { actionError } from '@/lib/action-error';
import { getFavoriteStore, MAX_FAVORITES_PER_USER } from '@/lib/favorites/store';
import { consume } from '@/lib/security/rate-limit';
import { requireProfile } from './kernel';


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
  if (!gate.allowed) throw new Error(actionError('actionError.rateLimited'));

  const store = getFavoriteStore();
  const existing = await store.find(profile.id, channelId);

  if (existing[0]) {
    if (intent === 'follow') return { favorited: true };
    await store.remove(profile.id, existing[0].id);
    revalidatePath('/favorites');
    revalidatePublicPath('/channels');
    revalidatePublicPath('/');
    return { favorited: false };
  }

  if (intent === 'unfollow') return { favorited: false };

  // Append at the end of the user's favorite list. The MAX(displayOrder)
  // query also doubles as our per-user count check — we read both `max` and
  // `n` in one round-trip rather than issuing a separate `count(*)`.
  const maxRows = await store.stats(profile.id);
  const currentCount = maxRows[0]?.n ?? 0;
  if (currentCount >= MAX_FAVORITES_PER_USER) {
    throw new Error(actionError('actionError.favoriteLimit', { max: MAX_FAVORITES_PER_USER }));
  }
  const nextOrder = (maxRows[0]?.max ?? -1) + 1;

  await store.insert({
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
  await getFavoriteStore().reorder(profile.id, orderedIds);
  revalidatePath('/favorites');
}

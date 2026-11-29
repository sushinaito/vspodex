'use server';

/**
 * Watch-history write actions.
 *
 * Deliberately no `revalidatePath` — same rule as `lib/actions/notes.ts`.
 * /history is `force-dynamic`, so a revalidate there is a no-op that still
 * costs a full re-render streamed back inside this POST. The /history client
 * buttons call `router.refresh()` after a successful delete instead.
 *
 * The heartbeat write does NOT live here: it posts to
 * `app/api/watch-progress/route.ts`, because the teardown flush needs a
 * keepalive request that outlives the document.
 */
import { clearWatchHistory, deleteWatchHistoryEntry } from '@/lib/watch-history/queries';
import { requireProfile } from './kernel';

/**
 * Remove one entry from the signed-in viewer's history.
 *
 * Scoped by user id in the query, so a forged entry id belonging to another
 * account deletes nothing rather than erroring — no membership oracle.
 */
export async function deleteWatchHistoryEntryAction(id: string): Promise<void> {
  const profile = await requireProfile();
  if (!id) throw new Error('Missing entry id.');

  await deleteWatchHistoryEntry(profile.id, id);
}

/** Wipe the signed-in viewer's entire history. */
export async function clearWatchHistoryAction(): Promise<void> {
  const profile = await requireProfile();

  await clearWatchHistory(profile.id);
}

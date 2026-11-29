'use server';

import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1AdminModerationStore } from '@/lib/admin/d1-moderation-store';

import { revalidatePath, revalidateTag } from 'next/cache';
import { invalidatePublicReads } from '@/lib/cache/public-read-cache';
import { z } from 'zod';
import { getDb, externalStreamer, eq } from '@tsukimi/db';
import { getSession, isAdmin } from '@/lib/auth/session';

const UpdateSchema = z.object({
  displayName: z.string().trim().max(120).optional(),
  avatarUrl: z.string().trim().url().max(500).optional().or(z.literal('')),
});

/**
 * Approve an external_streamer row and (optionally) clean up its
 * display label + avatar in the same call. The chip-render query gates
 * on `review_status='approved'`, so this is the action that promotes a
 * pending row onto every stream that mentions them.
 *
 * Returns void so transitions can fire-and-forget; throws on auth
 * failure (server actions surface thrown errors to the client).
 */
export async function approveExternalStreamerAction(
  id: string,
  patch: { displayName?: string; avatarUrl?: string } = {},
): Promise<void> {
  const session = await getSession();
  if (!isAdmin(session)) throw new Error('Not authorized.');
  const parsed = UpdateSchema.parse(patch);
  const native = getNativeWebStore(createD1AdminModerationStore);
  const db = native ? null : getDb();
  if (native) await native.updateExternal(id, {
      reviewStatus: 'approved',
      displayName: parsed.displayName && parsed.displayName.length > 0 ? parsed.displayName : undefined,
      avatarUrl: parsed.avatarUrl && parsed.avatarUrl.length > 0 ? parsed.avatarUrl : undefined,
      updatedAt: new Date(),
    });
  else await db!.update(externalStreamer).set({
      reviewStatus: 'approved',
      displayName: parsed.displayName && parsed.displayName.length > 0 ? parsed.displayName : undefined,
      avatarUrl: parsed.avatarUrl && parsed.avatarUrl.length > 0 ? parsed.avatarUrl : undefined,
      updatedAt: new Date(),
    }).where(eq(externalStreamer.id, id));
  revalidatePath('/admin/external-streamers');
  // Watch-page chip strip is rendered server-side without a tag, but the
  // home/archive +N pill uses `collab-lookup` revalidation. Bust both so a
  // freshly-approved external account shows up everywhere immediately.
  revalidateTag('collab-lookup', { expire: 0 });
  invalidatePublicReads('collab-lookup');
}

export async function rejectExternalStreamerAction(id: string): Promise<void> {
  const session = await getSession();
  if (!isAdmin(session)) throw new Error('Not authorized.');
  const native = getNativeWebStore(createD1AdminModerationStore);
  const db = native ? null : getDb();
  if (native) await native.updateExternal(id, { reviewStatus: 'rejected', updatedAt: new Date() });
  else await db!.update(externalStreamer).set({ reviewStatus: 'rejected', updatedAt: new Date() }).where(eq(externalStreamer.id, id));
  revalidatePath('/admin/external-streamers');
  revalidateTag('collab-lookup', { expire: 0 });
  invalidatePublicReads('collab-lookup');
}

/**
 * Update display name / avatar without changing review_status. Used by
 * the inline editor for already-approved rows whose label needs a tweak.
 */
export async function updateExternalStreamerAction(
  id: string,
  patch: { displayName?: string; avatarUrl?: string },
): Promise<void> {
  const session = await getSession();
  if (!isAdmin(session)) throw new Error('Not authorized.');
  const parsed = UpdateSchema.parse(patch);
  const native = getNativeWebStore(createD1AdminModerationStore);
  const db = native ? null : getDb();
  if (native) await native.updateExternal(id, {
      displayName: parsed.displayName ?? null,
      avatarUrl: parsed.avatarUrl && parsed.avatarUrl.length > 0 ? parsed.avatarUrl : null,
      updatedAt: new Date(),
    });
  else await db!.update(externalStreamer).set({
      displayName: parsed.displayName ?? null,
      avatarUrl: parsed.avatarUrl && parsed.avatarUrl.length > 0 ? parsed.avatarUrl : null,
      updatedAt: new Date(),
    }).where(eq(externalStreamer.id, id));
  revalidatePath('/admin/external-streamers');
  revalidateTag('collab-lookup', { expire: 0 });
  invalidatePublicReads('collab-lookup');
}

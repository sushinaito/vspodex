'use server';

import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1AdminModerationStore } from '@/lib/admin/d1-moderation-store';

import { revalidatePath, revalidateTag } from 'next/cache';
import { invalidatePublicReads } from '@/lib/cache/public-read-cache';
import { getDb, streamCollaborator, eq } from '@tsukimi/db';
import { getSession, isAdmin } from '@/lib/auth/session';

/**
 * Approve a pending stream_collaborator row by linking it to a roster
 * channel. Used when the LLM extracted a real collaborator but the
 * trigram match fell below the auto-approve threshold (or the LLM
 * didn't suggest a channel at all).
 */
export async function approveAsRosterAction(
  collabId: string,
  channelId: string,
): Promise<void> {
  const session = await getSession();
  if (!isAdmin(session)) throw new Error('Not authorized.');
  const native = getNativeWebStore(createD1AdminModerationStore);
  const db = native ? null : getDb();
  if (native) await native.updateCollaborator(collabId, {
      matchedChannelId: channelId,
      externalStreamerId: null,
      reviewStatus: 'approved',
    });
  else await db!.update(streamCollaborator).set({
      matchedChannelId: channelId,
      externalStreamerId: null,
      reviewStatus: 'approved',
    }).where(eq(streamCollaborator.id, collabId));
  revalidatePath('/admin/collaborators');
  // `{ expire: 0 }` = immediate expiry (not 'max' SWR): the admin's next page
  // view must reflect the change, not a stale cached lookup.
  revalidateTag('collab-lookup', { expire: 0 });
  invalidatePublicReads('collab-lookup');
}

/**
 * Approve a pending row by linking it to an existing external_streamer.
 * The chip-render gate uses external_streamer.review_status, so this
 * promotes the row to "approved" but the visible chip only appears once
 * the linked external_streamer is also approved (via /admin/external-streamers).
 */
export async function approveAsExternalAction(
  collabId: string,
  externalStreamerId: string,
): Promise<void> {
  const session = await getSession();
  if (!isAdmin(session)) throw new Error('Not authorized.');
  const native = getNativeWebStore(createD1AdminModerationStore);
  const db = native ? null : getDb();
  if (native) await native.updateCollaborator(collabId, {
      matchedChannelId: null,
      externalStreamerId,
      reviewStatus: 'approved',
    });
  else await db!.update(streamCollaborator).set({
      matchedChannelId: null,
      externalStreamerId,
      reviewStatus: 'approved',
    }).where(eq(streamCollaborator.id, collabId));
  revalidatePath('/admin/collaborators');
  revalidateTag('collab-lookup', { expire: 0 });
  invalidatePublicReads('collab-lookup');
}

/**
 * Reject a pending row — model false-positive (raw_name isn't a real
 * person, or is the host themselves, or is org-name spillover). Sets
 * review_status='rejected'; the chip query excludes rejected rows from
 * Source A so they never surface.
 */
export async function rejectCollaboratorAction(collabId: string): Promise<void> {
  const session = await getSession();
  if (!isAdmin(session)) throw new Error('Not authorized.');
  const native = getNativeWebStore(createD1AdminModerationStore);
  const db = native ? null : getDb();
  if (native) await native.updateCollaborator(collabId, { reviewStatus: 'rejected' });
  else await db!.update(streamCollaborator).set({ reviewStatus: 'rejected' }).where(eq(streamCollaborator.id, collabId));
  revalidatePath('/admin/collaborators');
  revalidateTag('collab-lookup', { expire: 0 });
  invalidatePublicReads('collab-lookup');
}

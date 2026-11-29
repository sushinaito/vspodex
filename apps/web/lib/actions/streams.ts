'use server';

import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createD1AdminModerationStore } from '@/lib/admin/d1-moderation-store';

import { revalidatePath } from 'next/cache';
import { revalidatePublicPath } from '@/lib/cache/revalidate-public';
import { getDb, stream, eq, HIDDEN_REASON_MANUAL_UNHIDE } from '@tsukimi/db';
import { getSession, isAdmin } from '@/lib/auth/session';

export async function setStreamHiddenAction(streamId: string, isHidden: boolean): Promise<void> {
  const session = await getSession();
  if (!isAdmin(session)) throw new Error('Not authorized.');
  const native = getNativeWebStore(createD1AdminModerationStore);
  const db = native ? null : getDb();
  // Any admin toggle is a manual decision. A hide clears automatic provenance
  // (NULL = moderator hide, which ingest never undoes on reschedule/archive
  // evidence). An un-hide is stamped `manual_unhide` rather than NULL: the
  // 15-minute cleanup sweep (`retireStaleAutoHides`) hides every visible
  // `scheduled` row past its no-show / placeholder window, so a NULL un-hide
  // of such a row would be silently re-hidden on the next tick, forever. The
  // marker is what the sweep skips; the CHECK in migration 0055 ties it to
  // `is_hidden = false`.
  if (native) await native.updateStream(streamId, {
      isHidden,
      hiddenReason: isHidden ? null : HIDDEN_REASON_MANUAL_UNHIDE,
      updatedAt: new Date(),
    });
  else await db!.update(stream).set({
      isHidden,
      hiddenReason: isHidden ? null : HIDDEN_REASON_MANUAL_UNHIDE,
      updatedAt: new Date(),
    }).where(eq(stream.id, streamId));
  revalidatePath('/admin/streams');
  revalidatePublicPath('/');
}

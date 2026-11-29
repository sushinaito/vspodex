'use server';

import { revalidatePath, revalidateTag } from 'next/cache';
import { getReleaseNoteStore } from '@/lib/release-notes/store';
import { getSession, isAdmin } from '@/lib/auth/session';
import { revalidatePublicPath } from '@/lib/cache/revalidate-public';
import { isUuid } from '@/lib/utils';
import { EDITING_DISABLED, mediaBaseUrl, releaseInputSchema, releaseNotesEditable } from './model';
import { RELEASE_NOTES_TAG } from './read';

export type SaveReleaseResult = { ok: true; id: string } | { ok: false; error: string };

type SaveInput = {
  /** Omit to create a new release. */
  id?: string;
  releaseDate: string;
  items: unknown;
  /** true publishes (or keeps published); false saves as a draft. */
  publish: boolean;
};

/** Public page + cached data + admin list, after any change. */
function refresh(): void {
  revalidateTag(RELEASE_NOTES_TAG, { expire: 0 });
  revalidatePublicPath('/updates');
  revalidatePath('/admin/updates');
}

async function requireAdmin(): Promise<string | null> {
  if (!isAdmin(await getSession())) return 'Not authorized.';
  return releaseNotesEditable() ? null : EDITING_DISABLED;
}

export async function saveReleaseNoteAction(input: SaveInput): Promise<SaveReleaseResult> {
  const denied = await requireAdmin();
  if (denied) return { ok: false, error: denied };
  if (input.id !== undefined && !isUuid(input.id)) return { ok: false, error: 'Unknown release.' };

  const parsed = releaseInputSchema(mediaBaseUrl()).safeParse({
    releaseDate: input.releaseDate,
    items: input.items,
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? ` (${issue.path.join(' › ')})` : '';
    return { ok: false, error: `${issue?.message ?? 'Invalid release.'}${where}` };
  }
  const { releaseDate, items } = parsed.data;
  const store = getReleaseNoteStore();

  // One release per date: report a clash instead of a constraint error.
  if (await store.clash(releaseDate, input.id)) return { ok: false, error: `A release for ${releaseDate} already exists.` };

  let id = input.id;
  try {
    const saved = await store.save({ id, releaseDate, items, publish: input.publish });
    if (!saved) return { ok: false, error: 'This release no longer exists.' };
    id ??= saved;
  } catch (error) {
    // e.g. another tab claimed the same date between the check and this write.
    const message = store.constraintMessage(error, releaseDate);
    if (message) return { ok: false, error: message };
    throw error;
  }
  refresh();
  return { ok: true, id };
}

export async function deleteReleaseNoteAction(id: string): Promise<SaveReleaseResult> {
  const denied = await requireAdmin();
  if (denied) return { ok: false, error: denied };
  if (!isUuid(id)) return { ok: false, error: 'Unknown release.' };
  await getReleaseNoteStore().delete(id);
  refresh();
  return { ok: true, id };
}

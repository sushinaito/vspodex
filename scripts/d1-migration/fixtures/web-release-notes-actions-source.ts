'use server';

import { revalidatePath, revalidateTag } from 'next/cache';
import { and, eq, getDb, ne, releaseNote, sql } from '@tsukimi/db';
import { getSession, isAdmin } from '@/lib/auth/session';
import { revalidatePublicPath } from '@/lib/cache/revalidate-public';
import { isUuid } from '@/lib/utils';
import { EDITING_DISABLED, mediaBaseUrl, releaseInputSchema, releaseNotesEditable, TOO_LARGE } from './model';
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

/** Postgres error code/constraint, whether thrown directly or wrapped by Drizzle. */
function pgError(error: unknown): { code?: string; constraint?: string } {
  for (let e: unknown = error, depth = 0; e && typeof e === 'object' && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    const { code, constraint_name } = e as { code?: unknown; constraint_name?: unknown };
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      return { code, constraint: typeof constraint_name === 'string' ? constraint_name : undefined };
    }
  }
  return {};
}

/** The database constraints are authoritative; map them to the editor's messages. */
function constraintMessage(error: unknown, releaseDate: string): string | null {
  const { code, constraint } = pgError(error);
  if (code === '23505' && constraint === 'release_note_release_date_key') return `A release for ${releaseDate} already exists.`;
  if (code === '23514' && constraint === 'release_note_items_size_check') return TOO_LARGE;
  return null;
}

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
  const db = getDb();

  // One release per date: report a clash instead of a constraint error.
  const clash = await db
    .select({ id: releaseNote.id })
    .from(releaseNote)
    .where(input.id ? and(eq(releaseNote.releaseDate, releaseDate), ne(releaseNote.id, input.id)) : eq(releaseNote.releaseDate, releaseDate))
    .limit(1);
  if (clash.length > 0) return { ok: false, error: `A release for ${releaseDate} already exists.` };

  const status = input.publish ? 'published' : 'draft';
  // Keep the first publish time across later edits; clear it on unpublish.
  const publishedAt = input.publish ? sql`coalesce(${releaseNote.publishedAt}, now())` : sql`null`;
  const values = { releaseDate, items, status, updatedAt: sql`now()` };

  let id = input.id;
  try {
    if (id) {
      const updated = await db
        .update(releaseNote)
        .set({ ...values, publishedAt })
        .where(eq(releaseNote.id, id))
        .returning({ id: releaseNote.id });
      if (updated.length === 0) return { ok: false, error: 'This release no longer exists.' };
    } else {
      const inserted = await db
        .insert(releaseNote)
        .values({ ...values, publishedAt: input.publish ? sql`now()` : null })
        .returning({ id: releaseNote.id });
      id = inserted[0]!.id;
    }
  } catch (error) {
    // e.g. another tab claimed the same date between the check and this write.
    const message = constraintMessage(error, releaseDate);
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
  await getDb().delete(releaseNote).where(eq(releaseNote.id, id));
  refresh();
  return { ok: true, id };
}

'use server';

/**
 * Note write actions. Deliberately do NOT call `revalidatePath` — see the
 * note above `createNoteAction`'s return.
 */
import { getDb, streamNote, eq, and } from '@tsukimi/db';
import { consume } from '@/lib/security/rate-limit';
import { allocateNote, type NoteAdmissionReason } from '@/lib/notes/admission';
import { isUuid } from '@/lib/utils';
import { requireProfile } from './kernel';

const MAX_BODY_LENGTH = 2000;

interface CreateNoteInput {
  streamId: string;
  body: string;
  positionSeconds: number | null;
}

interface CreateNoteResult {
  id: string;
  body: string;
  positionSeconds: number | null;
  createdAt: string;
}

export async function createNoteAction(input: CreateNoteInput): Promise<CreateNoteResult | { error: string; reason: NoteAdmissionReason; limit?: number }> {
  const profile = await requireProfile();

  if (!input || !isUuid(input.streamId) || typeof input.body !== 'string') {
    throw new Error('Invalid note.');
  }

  const trimmed = input.body.trim();
  if (trimmed.length === 0) throw new Error('Note cannot be empty.');
  if (trimmed.length > MAX_BODY_LENGTH) {
    throw new Error(`Note exceeds ${MAX_BODY_LENGTH} characters.`);
  }

  let position: number | null = null;
  if (input.positionSeconds != null) {
    if (!Number.isFinite(input.positionSeconds) || input.positionSeconds < 0 || input.positionSeconds > 2_147_483_647) {
      throw new Error('Invalid playback position.');
    }
    position = Math.floor(input.positionSeconds);
  }

  // 30 notes / minute per user — generous for human use, blocks scripts.
  const gate = consume(`note:${profile.id}`, 30, 60 * 1000);
  if (!gate.allowed) throw new Error('操作太頻繁，請稍後再試。');

  const result = await allocateNote({ userId: profile.id, streamId: input.streamId, body: trimmed, positionSeconds: position });
  if (result.error && result.reason) return { error: result.error, reason: result.reason, limit: result.limit };
  if (!result.note) throw new Error('Failed to save note.');

  // No `revalidatePath` here, and adding one back is a regression.
  //
  // /watch is `force-dynamic` with `maxDuration = 20`. A server action that
  // revalidates re-renders the current route INSIDE this same POST and streams
  // the RSC payload back, so every note submission paid for a full cold render
  // of the heaviest route in the app on top of the four round-trips above.
  // That is what produced the 20s "Task timed out" kills on
  // /watch/[platform]/[videoId] through 2026-08-14: the INSERT committed ~2s
  // in, the render hung, the function was killed, and the client rolled back
  // its optimistic row — reporting a failure for a note that was already
  // saved. It also purged the client router cache, re-firing a prefetch for
  // every visible <Link>.
  //
  // Nothing needs it: the caller reconciles its optimistic row against the
  // row returned below, and /notes is `force-dynamic` (so a revalidate there
  // was always a no-op) and refreshes itself after its own deletes. Cross-tab
  // sync is not worth turning a ~200ms write into a 20s timeout risk. If it
  // is ever wanted, tag the notes read and revalidate that tag — never the
  // watch path, and never `router.refresh()` on /watch (it resets the player).
  return result.note;
}

export async function deleteNoteAction(noteId: string): Promise<void> {
  const profile = await requireProfile();
  if (!isUuid(noteId)) throw new Error('Invalid note.');

  const db = getDb();

  // Scoping the delete to (id, user_id) makes a forged id from another
  // account a no-op rather than an authorization bypass.
  //
  // No revalidation, and no `.returning()` to drive one — see the note in
  // `createNoteAction`. Both callers already handle their own refresh: the
  // watch-page panel drops the row from local state, and /notes hides the row
  // then calls `router.refresh()` itself.
  await db
    .delete(streamNote)
    .where(and(eq(streamNote.id, noteId), eq(streamNote.userId, profile.id)));
}

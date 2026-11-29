'use server';

import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { recordPlay } from '@/lib/listening-history/queries';

// The bridge fires this on every play start; validation is defensive and
// the action gracefully no-ops on anything malformed. Fields are all
// optional individually but at least one identifier is required — the
// query layer enforces that.
const RecordPlaySchema = z.object({
  performanceId: z.string().uuid().nullable().optional(),
  songId: z.string().uuid().nullable().optional(),
  trackKey: z.string().min(1).max(256).nullable().optional(),
  durationMs: z.number().int().min(0).max(43_200_000).nullable().optional(),
});

type RecordPlayResult = { ok: true; recorded: boolean } | { ok: false };

/**
 * Record a play event for the current user. Best-effort:
 *   - Anonymous callers (no session): silently no-op.
 *   - Invalid input: silently no-op.
 *   - Missing table / DB error: silently no-op (handled in recordPlay).
 *
 * The action returns a small shape so the client can opt to log on the
 * dev console, but the bridge ignores it. NEVER throws to the caller —
 * playback must keep working even if the history pipeline is broken.
 */
export async function recordPlayAction(input: unknown): Promise<RecordPlayResult> {
  try {
    const session = await getSession();
    if (!session?.profile) return { ok: true, recorded: false };

    const parsed = RecordPlaySchema.safeParse(input);
    if (!parsed.success) return { ok: true, recorded: false };

    const recorded = await recordPlay({
      userId: session.profile.id,
      performanceId: parsed.data.performanceId ?? null,
      songId: parsed.data.songId ?? null,
      trackKey: parsed.data.trackKey ?? null,
      durationMs: parsed.data.durationMs ?? null,
    });
    return { ok: true, recorded };
  } catch {
    // Last-resort guard — recordPlay already swallows table-not-found,
    // but any other unexpected throw must not surface to the bridge.
    return { ok: false };
  }
}

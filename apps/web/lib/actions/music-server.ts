'use server';

import { getMusicPreferenceStore } from '@/lib/music/preference-store';
import { revalidatePublicPath } from '@/lib/cache/revalidate-public';
import { headers } from 'next/headers';
import { z } from 'zod';
import { getSession, isAdmin } from '@/lib/auth/session';
import { consume, ipFromHeaders } from '@/lib/security/rate-limit';
import { getMusicTrackByPerformanceId, type MusicTrackRow } from '@/lib/music/queries';
import { isUndefinedTableError } from '@/lib/db/undefined-table';
import type { ActionResult } from './kernel';
import type { DurationReportResult } from '@/lib/music/duration-reporting';
import type { MusicActionErrorCode } from '@/lib/music/action-errors';

/** Failures carry a code, never prose; the client translates it (lib/music/action-errors.ts). */
function fail(code: MusicActionErrorCode): ActionResult {
  return { ok: false, error: code };
}

const PreferenceSchema = z.object({
  performanceId: z.string().uuid().nullable(),
  autoplayEnabled: z.boolean(),
  volume: z.number().int().min(0).max(100).default(60),
});

/** Authorize the saved preference and ensure its performance is still approved. */
export async function setMusicPreferenceAction(input: unknown): Promise<ActionResult> {
  const session = await getSession();
  if (!session?.profile) return fail('NOT_SIGNED_IN');
  const parsed = PreferenceSchema.safeParse(input);
  if (!parsed.success) return fail('INVALID_INPUT');

  const now = new Date();
  if (parsed.data.performanceId) {
    try {
      const rows = await getMusicPreferenceStore().eligible(parsed.data.performanceId);
      if (!rows[0]) return fail('TRACK_UNAVAILABLE');
    } catch (err) {
      if (isUndefinedTableError(err)) return fail('UNAVAILABLE');
      throw err;
    }
  }

  try {
    await getMusicPreferenceStore().set(session.profile.id, parsed.data, now);
  } catch (err) {
    if (isUndefinedTableError(err)) return fail('UNAVAILABLE');
    throw err;
  }
  revalidatePublicPath('/music');
  revalidatePublicPath('/');
  return { ok: true };
}

const ResumeStateSchema = z.object({
  performanceId: z.string().uuid(),
  positionSeconds: z.number().int().min(0).max(43200),
});

/** Best-effort resume state. Playback never waits for this action. */
export async function setMusicResumeStateAction(input: unknown): Promise<ActionResult> {
  const session = await getSession();
  if (!session?.profile) return fail('NOT_SIGNED_IN');
  const parsed = ResumeStateSchema.safeParse(input);
  if (!parsed.success) return fail('INVALID_INPUT');

  const now = new Date();
  try {
    const updated = await getMusicPreferenceStore().updateResume(session.profile.id, parsed.data.performanceId, parsed.data.positionSeconds, now);
    if (updated[0]) return { ok: true };
    const rows = await getMusicPreferenceStore().eligible(parsed.data.performanceId);
    if (!rows[0]) return fail('TRACK_UNAVAILABLE');
    await getMusicPreferenceStore().insertResume(session.profile.id, parsed.data.performanceId, parsed.data.positionSeconds, now);
  } catch (err) {
    if (isUndefinedTableError(err)) return fail('UNAVAILABLE');
    throw err;
  }
  return { ok: true };
}

const MusicTrackLookupSchema = z.string().uuid();
export async function getLocalMusicTrackAction(input: unknown): Promise<MusicTrackRow | null> {
  const parsed = MusicTrackLookupSchema.safeParse(input);
  return parsed.success ? getMusicTrackByPerformanceId(parsed.data) : null;
}

const RecordDurationSchema = z.object({
  performanceId: z.string().uuid(),
  durationSeconds: z.number().int().min(1).max(43200),
});
const DURATION_LOOKUP_LIMIT = 120;
const DURATION_WRITE_LIMIT = 30;
const DURATION_RATE_WINDOW_MS = 5 * 60 * 1000;

/** Shared catalog writes require a freshly authorized admin, even for NULL-fill.
 * Client admission is only a quota optimization and cannot authorize this action.
 */
export async function recordPerformanceDurationAction(input: unknown): Promise<DurationReportResult> {
  const parsed = RecordDurationSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: 'INVALID_INPUT', error: 'Invalid input.' };

  // Keep cheap pre-auth flood protection separate from administrator allowances.
  const ip = ipFromHeaders(await headers());
  if (!consume(`music-duration-ingress:${ip}`, DURATION_LOOKUP_LIMIT, DURATION_RATE_WINDOW_MS).allowed) {
    return { ok: false, code: 'RATE_LIMITED', error: 'Too many duration updates. Try again shortly.' };
  }
  const session = await getSession();
  if (!isAdmin(session) || !session?.supabaseUserId) {
    return { ok: false, code: 'FORBIDDEN', error: 'Admin only.' };
  }
  const adminId = session.supabaseUserId;
  if (!consume(`music-duration-lookup:${adminId}`, DURATION_LOOKUP_LIMIT, DURATION_RATE_WINDOW_MS).allowed) {
    return { ok: false, code: 'RATE_LIMITED', error: 'Too many duration updates. Try again shortly.' };
  }

  let row: { id: string; durationSeconds: number | null } | undefined;
  try {
    const rows = await getMusicPreferenceStore().duration(parsed.data.performanceId);
    row = rows[0];
  } catch (err) {
    if (isUndefinedTableError(err)) return { ok: false, code: 'UNAVAILABLE', error: 'Music tables are not migrated yet.' };
    throw err;
  }
  if (!row) return { ok: false, code: 'NOT_FOUND', error: 'Track not found.' };
  // Identical reports do not touch updated_at or consume the write allowance.
  if (row.durationSeconds === parsed.data.durationSeconds) return { ok: true, updated: false };
  if (!consume(`music-duration-write:${adminId}`, DURATION_WRITE_LIMIT, DURATION_RATE_WINDOW_MS).allowed) {
    return { ok: false, code: 'RATE_LIMITED', error: 'Too many duration updates. Try again shortly.' };
  }
  try {
    await getMusicPreferenceStore().setDuration(parsed.data.performanceId, parsed.data.durationSeconds, new Date());
  } catch (err) {
    if (isUndefinedTableError(err)) return { ok: false, code: 'UNAVAILABLE', error: 'Music tables are not migrated yet.' };
    throw err;
  }
  return { ok: true, updated: true };
}

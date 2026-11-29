'use server';

import { descriptor, readSubtitleObject, storageConfig } from '@tsukimi/db/subtitle-objects';
import { getSubtitleFeedbackStore, MAX_REPORTS_PER_VIDEO, MAX_REPORTS_PER_PROFILE, MAX_REPORTS_TOTAL } from '@/lib/subtitles/feedback-store';
import { getAccountSettingsStore } from '@/lib/auth/account-settings-store';
import { getSession } from '@/lib/auth/session';
import { requireProfile, type ActionResult } from './kernel';
import { consume } from '@/lib/security/rate-limit';
import { isUuid } from '@/lib/utils';
import { subtitleAppearanceSchema } from '@/lib/subtitles/appearance';
import {
  isSubtitleFeedbackReason,
  type SubtitleFeedbackReason,
} from '@/lib/subtitles/feedback';

/**
 * Persist "don't show the AI-subtitle notice again" for the signed-in viewer.
 *
 * Deliberately does NOT call revalidatePath: this fires from the watch page
 * while a player is mounted, and revalidating /watch is what killed the live
 * player in the notes-panel regression (#713/#714). The client already knows
 * it acknowledged — it doesn't need the server tree back.
 *
 * Returns ok:false for anonymous callers rather than throwing; the checkbox is
 * only offered to signed-in viewers, so this is the belt to that suspenders.
 */
export async function acknowledgeAiSubtitleNoticeAction(): Promise<{ ok: boolean }> {
  const session = await getSession();
  if (!session?.profile) return { ok: false };

  await getAccountSettingsStore().updateProfile(session.profile.id, {
    aiSubtitleNoticeAckAt: new Date(), updatedAt: new Date(),
  });

  return { ok: true };
}

export interface ReportSubtitleFeedbackInput {
  platform: 'youtube' | 'twitch';
  videoId: string;
  trackRevision: string;
  targetLang: string;
  cueStartMs: number;
  cueEndMs: number;
  reason: SubtitleFeedbackReason;
}

/**
 * Log one fixed-reason report for the exact cue the viewer selected.
 *
 * The browser sends only identity coordinates plus the immutable revision it
 * received from the CDN. Source/translated text and model metadata are copied
 * from that server-owned revision here, preventing a forged client from
 * turning this structured feature into arbitrary-text storage.
 */
export async function reportSubtitleFeedbackAction(
  input: ReportSubtitleFeedbackInput,
): Promise<ActionResult> {
  const profile = await requireProfile();

  if (
    !input ||
    typeof input !== 'object' ||
    (input.platform !== 'youtube' && input.platform !== 'twitch') ||
    typeof input.videoId !== 'string' ||
    input.videoId.length < 1 ||
    input.videoId.length > 255 ||
    typeof input.trackRevision !== 'string' ||
    !isUuid(input.trackRevision) ||
    input.targetLang !== 'zh-Hant' ||
    !Number.isInteger(input.cueStartMs) ||
    !Number.isInteger(input.cueEndMs) ||
    input.cueStartMs < 0 ||
    input.cueEndMs <= input.cueStartMs ||
    // PostgreSQL `integer` ceiling, rather than an arbitrary stream length.
    input.cueEndMs > 2_147_483_647 ||
    !isSubtitleFeedbackReason(input.reason)
  ) {
    return { ok: false, error: 'Invalid subtitle feedback.' };
  }

  // Human-speed ceiling. The unique index also makes identical retries a
  // no-op, while still allowing one cue to carry multiple distinct problems.
  const gate = consume(`subtitle-feedback:${profile.id}`, 12, 60 * 1000);
  if (!gate.allowed) return { ok: false, error: 'Too many reports. Please try again later.' };

  const store = getSubtitleFeedbackStore();
  const attempt = (objectCue: unknown = null, objectHash: string | null = null) => store.attempt(profile.id, input, objectCue, objectHash);

  let row: Awaited<ReturnType<typeof attempt>>[number] | undefined;
  try {
    row = (await attempt())[0];
  } catch {
    // Lock contention and ambiguous commit failures are safe to retry through
    // the existing identity key; never replay a write automatically.
    return {ok:false,error:'Subtitle feedback is temporarily unavailable. Please try again later.'};
  }
  if (!row?.found && row?.object) {
    if (row.already) return {ok:true};
    if (Number(row.on_video)>=MAX_REPORTS_PER_VIDEO || Number(row.total)>=MAX_REPORTS_PER_PROFILE || Number(row.total_rows)>=MAX_REPORTS_TOTAL) {
      return {ok:false,error:'Report limit reached for this account or video.'};
    }
    try {
      const metadata = descriptor(row.object);
      const config = storageConfig();
      if (!await store.reserveDownload(metadata.payloadBytes)) return {ok:false,error:'Subtitle feedback is temporarily unavailable. Please try again later.'};
      // Both capacity transactions end before/after this external HTTP wait.
      const {cues} = await readSubtitleObject(metadata,config);
      const cue = cues.find(value => value && typeof value==='object' &&
        Number((value as {s?:unknown}).s)===input.cueStartMs && Number((value as {e?:unknown}).e)===input.cueEndMs);
      if (cue) row = (await attempt(cue,metadata.payloadSha256))[0];
    } catch {
      return {ok:false,error:'Subtitle feedback is temporarily unavailable. Please try again later.'};
    }
  }
  if (!row?.found) return { ok: false, error: 'Subtitle line not found.' };
  if (!row.inserted && !row.already) {
    // Refused by the statement. Decide why from the same snapshot rather
    // than assuming: a concurrent identical report (two tabs, a retried
    // action after a dropped response) also lands here — it lost the unique
    // index race, which is the same outcome as the retry branch above.
    const capped =
      Number(row.on_video) >= MAX_REPORTS_PER_VIDEO ||
      Number(row.total) >= MAX_REPORTS_PER_PROFILE ||
      Number(row.total_rows) >= MAX_REPORTS_TOTAL;
    if (capped) return { ok: false, error: 'Report limit reached for this account or video.' };
  }

  // Never revalidate /watch: doing so remounts the player. The report has no
  // read-side state on this page anyway.
  return { ok: true };
}

/** One explicit save; never refresh/revalidate the mounted watch player. */
export async function saveSubtitleAppearanceAction(input: unknown): Promise<{ ok: boolean }> {
  const parsed = subtitleAppearanceSchema.safeParse(input);
  if (!parsed.success) return { ok: false };
  const session = await getSession();
  if (!session?.profile) return { ok: false };
  if (!consume(`subtitle-appearance:${session.profile.id}`, 6, 60_000).allowed) {
    return { ok: false };
  }
  try {
    await getAccountSettingsStore().updateProfile(session.profile.id, {
      subtitleAppearance: parsed.data, updatedAt: new Date(),
    });
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

import type { SubtitleObjectMetadata } from '@tsukimi/db/subtitle-objects';
import type { ReportSubtitleFeedbackInput } from '@/lib/actions/subtitles';
import { getNativeWebStore } from '@/lib/db/native-web-context';
import { createPostgresSubtitleFeedbackStore } from './postgres-feedback-store';
import { createD1SubtitleFeedbackStore } from './d1-feedback-store';
/**
 * Absolute ceilings on stored reports, on top of the per-minute rate limit.
 *
 * The limiter alone bounds speed, not volume: it is per-process, so parallel
 * requests landing on different Vercel instances each get a fresh 12/min
 * bucket, and a patient script can still walk every published cue × every
 * reason — ~1.6M distinct rows (~790 MB at ~495 B/row) against a database
 * with ~45 MB of headroom before the publisher's size guard trips. Mirrors
 * notes.ts's MAX_NOTES_PER_STREAM: one count in the same statement, refuse
 * past the line. Per-video keeps one account from carpeting a track; per-profile
 * bounds the account's total at ~250 KB, so the table can only grow with the
 * number of real signed-in reporters.
 */
export const MAX_REPORTS_PER_VIDEO = 40;
export const MAX_REPORTS_PER_PROFILE = 500;
/**
 * Table-wide ceiling. The per-profile cap bounds one account, not the sum:
 * ~110 accounts at their cap (an account farm, or a year of real reporters)
 * is ~45 MB with the four indexes — the whole free-tier headroom, and the
 * publisher's 460 MB size guard would then refuse every subtitle publish.
 * 30,000 rows is ~24 MB worst case; raise it deliberately, with a reader and
 * a retention policy, not by accident. A count over the created_at index.
 */
export const MAX_REPORTS_TOTAL = 30_000;
export interface SubtitleFeedbackOutcome {
  found: boolean; inserted: boolean; already: boolean;
  // Ceiling samples. null: this store did not need that one to reach the outcome.
  on_video: number | string | null; total: number | string | null; total_rows: number | string | null;
  object: SubtitleObjectMetadata | null;
}
export interface SubtitleFeedbackStore {
  attempt(profileId: string, input: ReportSubtitleFeedbackInput, objectCue?: unknown, objectHash?: string | null): Promise<SubtitleFeedbackOutcome[]>;
  reserveDownload(bytes: number): Promise<boolean>;
}
export function getSubtitleFeedbackStore(): SubtitleFeedbackStore {
  return getNativeWebStore(createD1SubtitleFeedbackStore) ?? createPostgresSubtitleFeedbackStore();
}

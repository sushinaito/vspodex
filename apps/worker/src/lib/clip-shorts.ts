/**
 * Is this upload a YouTube Short?
 *
 * The first implementation used `duration <= 60s`, which is wrong twice over:
 *
 *   - **Wrong signal.** A Short is defined by being VERTICAL, not by being
 *     brief. Plenty of ordinary landscape clips run under a minute, and they
 *     were all being given the 9:16 card treatment.
 *   - **Wrong number.** YouTube raised the Shorts ceiling from 60s to 3
 *     minutes in October 2024, so even as a heuristic the threshold was two
 *     years stale. A measured example from our own data: `2Ls3a-7KqT8` is
 *     1m52s and unmistakably a Short — the old rule called it a normal video.
 *
 * Two authoritative signals are used instead, both free:
 *
 *   1. The RSS feed's alternate link. YouTube itself writes
 *      `.../shorts/<id>` for a Short and `.../watch?v=<id>` otherwise. When
 *      present this is the answer — no inference required.
 *   2. The player embed's aspect ratio from `videos.list?part=player`. That
 *      part costs nothing (videos.list is 1 unit regardless of parts) and
 *      `maxHeight=8192` pins the embed so width/height is the true ratio.
 *      Verified against live data: Shorts return 4608x8192 (0.56), ordinary
 *      clips 14564x8192 (1.78) — the two are not close, so the threshold is
 *      not delicate.
 *
 * Duration survives only as a secondary bound on signal 2, matching YouTube's
 * actual rule (vertical AND <= 3 minutes), so a genuinely long vertical video
 * is not mislabelled a Short.
 */

/** YouTube's Shorts ceiling since October 2024. Was 60s before that. */
const SHORT_MAX_SECONDS = 180;

/** Below this the video is portrait. Real values cluster at 0.56 vs 1.78. */
const PORTRAIT_RATIO_MAX = 1;

interface ShortsSignals {
  /** From the RSS alternate link. Authoritative when set. */
  isShortLink?: boolean | null;
  /** Player embed width/height. <1 is portrait. */
  aspectRatio?: number | null;
  durationSeconds?: number | null;
}

/**
 * Returns null when nothing usable is available — the caller should leave the
 * existing value alone rather than guess. That matters on the quota-exhausted
 * ingest path, where enrichment is skipped and only the RSS link exists.
 */
export function classifyShort(signals: ShortsSignals): boolean | null {
  // 1. YouTube said so itself.
  if (signals.isShortLink === true) return true;

  // 2. Aspect ratio, bounded by the real duration rule.
  if (typeof signals.aspectRatio === 'number' && Number.isFinite(signals.aspectRatio)) {
    if (signals.aspectRatio >= PORTRAIT_RATIO_MAX) return false;
    const dur = signals.durationSeconds;
    if (typeof dur === 'number' && dur > SHORT_MAX_SECONDS) return false;
    return true;
  }

  // An explicit "not a /shorts/ link" is weak on its own — the feed only
  // covers the newest 15 uploads, and everything else reaches us without it.
  if (signals.isShortLink === false) return false;

  return null;
}

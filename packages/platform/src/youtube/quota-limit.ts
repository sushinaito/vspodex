/**
 * The daily YouTube Data API quota ceiling, resolved from env — single source
 * of truth for every runtime that throttles on it (the worker poll loop, the
 * one-shot CLIs run by GitHub Actions crons, and the web import actions).
 *
 * Why this is not just `parseInt(process.env.X ?? '10000', 10)` at each site:
 *
 *   * The default was 10000 — Google's *unrequested* project default — while
 *     this project's approved ceiling is 60000. Every caller therefore had to
 *     remember to set YOUTUBE_DAILY_QUOTA_LIMIT, and any that forgot silently
 *     throttled 6x too early: at ~9.5k recorded units the poll loop flips to
 *     mode 'stop' and the cron writes zero work while reporting success. That
 *     has bitten this repo more than once (see the classify-streams and
 *     refresh-channel-playlists workflows, which each carry a paragraph about
 *     it). Defaulting to the real ceiling makes a forgotten env var fail OPEN
 *     — we spend real quota and Google rejects the overflow with a loud 403 —
 *     rather than fail closed and quietly do nothing.
 *   * A malformed value used to yield NaN, and every downstream comparison
 *     against NaN is false, so `pct >= 0.95` never fired: a typo'd limit
 *     disabled throttling entirely. That is the one failure mode worth being
 *     strict about, so a non-finite or non-positive value falls back to the
 *     default instead of propagating.
 *
 * Keep the deployed env vars set anyway (Render, and the three YouTube-calling
 * workflows) — the default is a safety net, not the configuration.
 */

/** Tsubaki's approved daily ceiling for the YouTube Data API v3 project. */
export const YOUTUBE_DAILY_QUOTA_DEFAULT = 60_000;

/**
 * Resolve the daily ceiling from a raw env value. Pure so it can be tested
 * without touching `process.env`; callers normally pass
 * `process.env.YOUTUBE_DAILY_QUOTA_LIMIT`.
 */
export function resolveYouTubeDailyQuotaLimit(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return YOUTUBE_DAILY_QUOTA_DEFAULT;
  const parsed = Number.parseInt(raw, 10);
  // NaN, Infinity, 0 and negatives all make the pct comparisons meaningless
  // (NaN in particular disables throttling silently), so none of them are
  // allowed through as a "limit".
  if (!Number.isFinite(parsed) || parsed <= 0) return YOUTUBE_DAILY_QUOTA_DEFAULT;
  return parsed;
}

/**
 * The calendar day a YouTube Data API call is billed against.
 *
 * Google resets the daily quota at midnight *Pacific*, not UTC. Every quota
 * bucket in this repo used `current_date` on a UTC-timezone Postgres (or the
 * JS equivalent, `new Date().toISOString().slice(0, 10)`), which puts our day
 * boundary 7-8 hours early and breaks the poll-loop throttle in both
 * directions:
 *
 *   * 07:00–24:00 UTC — our bucket still carries spend from before Google's
 *     reset, so the throttle reads high and degrades YouTube coverage while
 *     real headroom remains. Observed 2026-07-30: the worker read 48,295
 *     (80.5%, mode 'live-only', 28 of 33 channels dropped from polling) while
 *     the Cloud console read 39,024 (65.0%). The 9,271 difference was exactly
 *     our 00:00–07:00 UTC spend, which Google had already discarded.
 *   * 00:00–07:00 UTC — our bucket has rolled over while Google's has not, so
 *     we read ~0 and believe the whole ceiling is free. That is the direction
 *     that fails OPEN: the guard never gets to degrade gracefully and the
 *     first symptom is a hard 403 quotaExceeded.
 *
 * This is one JS implementation that every caller passes as a bound parameter,
 * rather than a SQL `AT TIME ZONE` fragment duplicated per query. The upsert
 * key is (usage_date, api_key_suffix) across three writers — the worker, the
 * web recorder and the WebSub route — so a reader and a writer disagreeing
 * about "today" would silently split one day across two rows.
 */

/** IANA zone Google bills the YouTube Data API daily quota in. */
export const YOUTUBE_QUOTA_TIME_ZONE = 'America/Los_Angeles';

const dayFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: YOUTUBE_QUOTA_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * `YYYY-MM-DD` for the Pacific day `at` falls in. DST comes from the host tz
 * database, so the boundary tracks 07:00 UTC under PDT and 08:00 UTC under
 * PST without a hardcoded offset.
 *
 * Built from `formatToParts` rather than `format` so the output shape does not
 * depend on the runtime's ICU locale data.
 */
export function youtubeQuotaDay(at: Date = new Date()): string {
  const parts = dayFormatter.formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

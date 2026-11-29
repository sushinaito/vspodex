/** Daily ordinary-unit budget shared by keys in one YouTube API project.
 * Set YOUTUBE_DAILY_QUOTA_LIMIT in each runtime to the project's approved grant.
 */
export const YOUTUBE_DAILY_QUOTA_DEFAULT = 10_000;

export function resolveYouTubeDailyQuotaLimit(raw: string | undefined): number {
  const value = raw?.trim();
  if (!value || !/^\d+$/.test(value)) return YOUTUBE_DAILY_QUOTA_DEFAULT;
  const limit = Number(value);
  return Number.isSafeInteger(limit) && limit > 0 ? limit : YOUTUBE_DAILY_QUOTA_DEFAULT;
}

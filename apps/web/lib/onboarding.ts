import { rankChannels, type SearchableChannel } from './search/channel-index';

export const MAX_ONBOARDING_FOLLOWS = 12;

/** The welcome page is first-run only; the server action must match. */
export function hasCompletedOnboarding(onboardedAt: Date | null | undefined): boolean {
  return onboardedAt != null;
}

/**
 * Keep a signup that began from a real page on that page. A signup begun from
 * the generic home page has no task to resume, so a completed set of follows
 * opens the dashboard that immediately demonstrates what the setup bought.
 */
export function onboardingDestination(nextUrl: string, followCount: number): string {
  if (nextUrl !== '/') return nextUrl;
  return followCount > 0 ? '/favorites' : '/';
}

/**
 * The picker's search: the full roster (in the server's alphabetical order)
 * for an empty query, otherwise the header typeahead's ranking over the same
 * names, slugs, kana/romaji spellings and nicknames — so "ka" leads with the
 * kaga-* prefix matches instead of whichever mid-word hit sorts first.
 */
export function filterOnboardingChannels<T extends SearchableChannel>(
  channels: readonly T[],
  query: string,
): T[] {
  if (!query.trim()) return [...channels];
  return rankChannels(channels, query);
}

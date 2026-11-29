/**
 * Persistence for the watch-page clip filter.
 *
 * The choice is a viewing preference, not a property of one stream, so it
 * survives navigation the way /clips' choice survives in the URL. localStorage
 * rather than a query param for the same reason the filter runs client-side at
 * all: changing the watch URL re-renders the page and replaces the player
 * iframe. Anonymous visitors get the same behaviour as signed-in ones, which
 * is why this is not a `user_*` table.
 */
import {
  CLIP_LANGUAGE_PARAMS,
  CLIP_SHORTS_PARAMS,
  type ClipLanguageParam,
  type ClipShortsParam,
} from '@/lib/clips/filters';

export const WATCH_CLIP_FILTER_STORAGE_KEY = 'tsubaki:watchClipFilter:v1';

export interface WatchClipFilter {
  language: ClipLanguageParam;
  shorts: ClipShortsParam;
}

/**
 * Nulls mean "never chosen" — distinct from a stored `all`, which is a real
 * choice and must override the locale default rather than fall back to it.
 */
export function readWatchClipFilter(): {
  language: ClipLanguageParam | null;
  shorts: ClipShortsParam | null;
} {
  if (typeof window === 'undefined') return { language: null, shorts: null };
  try {
    const raw = window.localStorage.getItem(WATCH_CLIP_FILTER_STORAGE_KEY);
    if (!raw) return { language: null, shorts: null };
    const parsed = JSON.parse(raw) as Partial<WatchClipFilter>;
    return {
      language: CLIP_LANGUAGE_PARAMS.includes(parsed.language as ClipLanguageParam)
        ? (parsed.language as ClipLanguageParam)
        : null,
      shorts: CLIP_SHORTS_PARAMS.includes(parsed.shorts as ClipShortsParam)
        ? (parsed.shorts as ClipShortsParam)
        : null,
    };
  } catch {
    return { language: null, shorts: null };
  }
}

export function writeWatchClipFilter(filter: WatchClipFilter): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(WATCH_CLIP_FILTER_STORAGE_KEY, JSON.stringify(filter));
  } catch {
    // localStorage is unavailable in some privacy modes; the filter still
    // applies for this page view.
  }
}

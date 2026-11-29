/**
 * Query-param ↔ filter translation for the clips surfaces.
 *
 * Lives outside both the client component and queries.ts because the page
 * (server), the /api/clips route (server) and the filter UI (client) all need
 * the same mapping, and duplicating it is how the URL and the SQL drift apart.
 */
import type { ClipLanguage } from '@tsukimi/db';
import type { Locale } from '@/lib/i18n';
import { ARCHIVE_RANGES, ARCHIVE_RANGE_DAYS, CLEAR_ARCHIVE_TIME, buildArchiveHref, parseArchiveFilters,
  withArchiveFilter, type ArchiveFacetSpec, type ArchiveFilterState } from '@/lib/streams/archive-filters';

export const CLIP_ARCHIVE_SPEC: ArchiveFacetSpec = {
  facets: ['time', 'member'], timeBasis: 'ended', pager: 'pages',
};

export function parseClipArchiveFilters(params: Record<string, string | undefined>): ArchiveFilterState {
  // Keep old shared ?talent= URLs working; new URLs use the shared multi-select.
  const state = parseArchiveFilters({ ...params, member: params.member ?? params.talent }, CLIP_ARCHIVE_SPEC);
  if (!state.range && !state.year && !state.from && params.range !== 'all') state.range = '7d';
  return state;
}

export function buildClipHref(state: ArchiveFilterState, options: {
  language: string; shorts: string; favorites: boolean;
}): string {
  return buildArchiveHref('/clips', state, {
    favorites: options.favorites ? '1' : undefined,
    lang: options.language,
    range: !state.range && !state.year && !state.from ? 'all' : undefined,
    shorts: options.shorts === 'all' ? undefined : options.shorts,
  });
}

/**
 * Href for the "Favorites only" toggle. Switching INTO favourites widens time
 * and language to all: a saved clip is one the viewer already chose, so the
 * browse defaults (7 days, own language) would only hide some of them.
 * Switching back out keeps whatever the viewer had.
 */
export function clipFavoritesToggleHref(state: ArchiveFilterState, options: {
  language: string; shorts: string; favorites: boolean;
}): string {
  if (options.favorites) return buildClipHref(withArchiveFilter(state, {}), { ...options, favorites: false });
  return buildClipHref(withArchiveFilter(state, CLEAR_ARCHIVE_TIME), { ...options, language: 'all', favorites: true });
}

/**
 * "All →" from a channel page's clips section: every clip of that talent, not
 * the /clips browse defaults (last 7 days in the viewer's own language).
 */
export function talentClipsHref(channelSlug: string): string {
  return `/clips?${new URLSearchParams({ member: channelSlug, range: 'all', lang: 'all' })}`;
}

export const CLIP_RANGE_PARAMS =['all', ...ARCHIVE_RANGES] as const;
export type ClipRangeParam = (typeof CLIP_RANGE_PARAMS)[number];

/** Bare entry URLs stay recent; only an explicit `all` removes the date bound. */
export function resolveClipRange(raw: string | undefined | null): ClipRangeParam {
  return CLIP_RANGE_PARAMS.includes(raw as ClipRangeParam) ? raw as ClipRangeParam : '7d';
}

export function clipRangeDays(range: ClipRangeParam): number | undefined {
  return range === 'all' ? undefined : ARCHIVE_RANGE_DAYS[range];
}

export const CLIP_LANGUAGE_PARAMS = ['all', 'ja', 'zh', 'en', 'ko'] as const;
export type ClipLanguageParam = (typeof CLIP_LANGUAGE_PARAMS)[number];

export const CLIP_SHORTS_PARAMS = ['all', 'no', 'only'] as const;
export type ClipShortsParam = (typeof CLIP_SHORTS_PARAMS)[number];

/**
 * The clip language a visitor gets when they have not chosen one.
 *
 * Derived from the UI locale, which `getRequestLocale` already resolves from
 * the user's saved preference, then the `ts-locale` cookie, then
 * Accept-Language. A zh-Hant reader landing on a wall of Japanese clips they
 * cannot follow is a bad first impression; defaulting to their own language
 * and letting them widen to "All" is the friendlier order.
 *
 * Both Chinese scripts collapse to the single `zh` param — see
 * `languageParamToFilter` for why.
 */
export function defaultLanguageParamForLocale(locale: Locale): ClipLanguageParam {
  switch (locale) {
    case 'ja':
      return 'ja';
    case 'en':
      return 'en';
    case 'zh-Hant':
    case 'zh-Hans':
      return 'zh';
    default:
      return 'all';
  }
}

/**
 * Resolve the effective language param.
 *
 * An absent param means "not chosen yet" and falls back to the locale
 * default. An explicit `?lang=all` is a real choice and is honoured — that is
 * the escape hatch out of the locale default.
 */
export function resolveLanguageParam(
  raw: string | undefined | null,
  locale: Locale,
): ClipLanguageParam {
  if (raw == null || raw === '') return defaultLanguageParamForLocale(locale);
  return normalizeLanguageParam(raw);
}

export function normalizeLanguageParam(raw: string | undefined | null): ClipLanguageParam {
  return CLIP_LANGUAGE_PARAMS.includes(raw as ClipLanguageParam)
    ? (raw as ClipLanguageParam)
    : 'all';
}

export function normalizeShortsParam(raw: string | undefined | null): ClipShortsParam {
  return CLIP_SHORTS_PARAMS.includes(raw as ClipShortsParam) ? (raw as ClipShortsParam) : 'all';
}

/** Map the `lang` param onto the concrete enum values the query filters by. */
export function languageParamToFilter(param: ClipLanguageParam): ClipLanguage[] | undefined {
  switch (param) {
    case 'ja':
      return ['ja'];
    case 'en':
      return ['en'];
    case 'ko':
      return ['ko'];
    // Both Chinese scripts sit under one control: the per-talent clip pool is
    // thin, and a zh-Hans reader is not blocked by zh-Hant subtitles.
    // Splitting them would halve an already-small result set for no benefit.
    case 'zh':
      return ['zh-Hant', 'zh-Hans'];
    default:
      return undefined;
  }
}

/** `undefined` = both; `true` = only Shorts; `false` = exclude Shorts. */
export function shortsParamToFilter(param: ClipShortsParam): boolean | undefined {
  if (param === 'only') return true;
  if (param === 'no') return false;
  return undefined;
}

/**
 * The same two filters, as predicates over an already-fetched clip.
 *
 * The watch panel filters in the browser rather than in SQL: changing a query
 * param there would be a soft navigation, which re-renders the whole watch
 * tree and replaces the player iframe mid-stream. These predicates are the
 * client-side twin of the SQL above and live beside it so the two cannot
 * disagree about what `zh` or `no` mean.
 */
export function clipMatchesLanguage(
  language: ClipLanguage | null,
  param: ClipLanguageParam,
): boolean {
  const wanted = languageParamToFilter(param);
  if (!wanted) return true;
  return language != null && wanted.includes(language);
}

export function clipMatchesShorts(isShort: boolean, param: ClipShortsParam): boolean {
  const wanted = shortsParamToFilter(param);
  return wanted === undefined || isShort === wanted;
}

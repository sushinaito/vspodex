/**
 * Archive filter state — the URL contract behind the `<ArchiveFilterBar>`.
 *
 * Everything the bar can express lives in the query string, so a filtered
 * archive is shareable, right-click-openable and server-rendered. The bar
 * itself renders real `<Link>`s; this module is the single place that knows
 * how a filter turns into a param and back.
 *
 * Kept free of Drizzle imports so the `'use client'` bar can import the
 * option tables without dragging the `postgres` driver into the browser
 * bundle — the same constraint that split `game-filters.ts` out of
 * `queries.ts`.
 */

import type { Locale, TranslationKey } from '@/lib/i18n';

/**
 * Rolling windows — the UNION of every vocabulary that shipped before the
 * shared bar. `/category` emitted `1m`/`3m`/`1y`; the channel archive emitted
 * `1m`/`3m`/`6m`. Both sets of links are out in the wild in bookmarks and
 * shares, so the union is the only table that breaks neither. Surfaces render
 * whichever subset they declare; the parser accepts all of them everywhere.
 *
 * `3d` is the successor of `/filter/recent`, which was a fixed "ended in the
 * last 72h" feed. That page is now a 308 to `/streams?range=3d`, so the
 * window has to be expressible as a range token or the redirect would land
 * on a wider archive than the link promised.
 */
export const ARCHIVE_RANGES = ['3d', '7d', '1m', '3m', '6m', '1y'] as const;
export type ArchiveRange = (typeof ARCHIVE_RANGES)[number];

export const ARCHIVE_RANGE_DAYS: Record<ArchiveRange, number> = {
  '3d': 3,
  '7d': 7,
  '1m': 30,
  '3m': 90,
  '6m': 180,
  '1y': 365,
};

export const ARCHIVE_RANGE_LABELS: Record<ArchiveRange, TranslationKey> = {
  '3d': 'filter.range3d',
  '7d': 'filter.range7d',
  '1m': 'channel.archiveRange1m',
  '3m': 'channel.archiveRange3m',
  '6m': 'channel.archiveRange6m',
  '1y': 'category.range1y',
};

/**
 * Length buckets, in minutes, over `actual_end_at - actual_start_at`.
 * Half-open so the three buckets partition every stream that has both
 * timestamps; rows missing `actual_start_at` fall in none of them and are
 * excluded by a length filter rather than silently bucketed.
 */
export const ARCHIVE_DURATIONS = ['short', 'mid', 'long'] as const;
export type ArchiveDuration = (typeof ARCHIVE_DURATIONS)[number];

export const ARCHIVE_DURATION_BOUNDS: Record<
  ArchiveDuration,
  { minMinutes: number; maxMinutes: number | null }
> = {
  short: { minMinutes: 0, maxMinutes: 30 },
  mid: { minMinutes: 30, maxMinutes: 120 },
  long: { minMinutes: 120, maxMinutes: null },
};

export const ARCHIVE_DURATION_LABELS: Record<ArchiveDuration, TranslationKey> = {
  short: 'filter.durShort',
  mid: 'filter.durMid',
  long: 'filter.durLong',
};

/** Content markers. Each is an EXISTS against a side table — see
 *  `buildArchiveFlagCondition` in ./queries. */
export const ARCHIVE_FLAGS = ['sub', 'collab', 'clip'] as const;
export type ArchiveFlag = (typeof ARCHIVE_FLAGS)[number];

export const ARCHIVE_FLAG_LABELS: Record<ArchiveFlag, TranslationKey> = {
  sub: 'filter.flagSub',
  collab: 'filter.flagCollab',
  clip: 'filter.flagClip',
};

/**
 * Sort orders. Deliberately no "most viewers": `stream.concurrent_viewers` on
 * an ended row is whatever the last poll saw before the broadcast closed, not
 * a peak, and the real samples in `stream_viewer_snapshot` are pruned at 180
 * days (apps/worker/src/cli/prune-viewer-snapshots.ts). Over an archive that
 * reaches back to 2022 that control would be silently meaningless for most of
 * the rows it claims to order.
 */
export const ARCHIVE_SORTS = ['new', 'old', 'long'] as const;
export type ArchiveSort = (typeof ARCHIVE_SORTS)[number];

export const ARCHIVE_SORT_LABELS: Record<ArchiveSort, TranslationKey> = {
  new: 'filter.sortNew',
  old: 'filter.sortOld',
  long: 'filter.sortLong',
};

export type ArchivePlatform = 'youtube' | 'twitch';
export type ArchiveBranch = 'JP' | 'EN';

export interface ArchiveFilterState {
  /** Rolling window. Mutually exclusive with `year` and `from`/`to`. */
  range: ArchiveRange | null;
  /** Calendar year (UTC). */
  year: number | null;
  /** Custom range, inclusive, as `YYYY-MM-DD` in UTC. Both or neither. */
  from: string | null;
  to: string | null;
  /**
   * Platform and branch are single-valued on purpose: each has exactly two
   * options, so "both selected" is the same query as "none selected". The bar
   * still renders them as checkboxes and collapses a full selection back to
   * no param, which keeps the URL short and `readBranchParam` unchanged.
   */
  platform: ArchivePlatform | null;
  branch: ArchiveBranch | null;
  /**
   * Category value, as `?game=`. Free-form: a curated slug ("apex"), an LLM
   * game name ("Stardew Valley") or a stream type ("雑談") all filter the
   * same way — see `buildCategoryCondition`.
   */
  game: string | null;
  /** Channel slugs. Empty = every member. */
  members: string[];
  durations: ArchiveDuration[];
  flags: ArchiveFlag[];
  sort: ArchiveSort;
  page: number;
}

export const EMPTY_ARCHIVE_FILTERS: ArchiveFilterState = {
  range: null,
  year: null,
  from: null,
  to: null,
  platform: null,
  branch: null,
  game: null,
  members: [],
  durations: [],
  flags: [],
  sort: 'new',
  page: 1,
};

/**
 * One dimension the shared bar knows how to render.
 *
 * `dur` and `flag` share a single "更多" trigger in the bar but stay separate
 * here, because a surface can legitimately want lengths without markers.
 */
export type ArchiveFacet =
  | 'time'
  | 'game'
  | 'platform'
  | 'member'
  | 'branch'
  | 'dur'
  | 'flag'
  | 'sort';

/** How a surface paginates. See `<CollectionPager>` for the rendering. */
export type CollectionPagerMode = 'pages' | 'more' | 'none';

export interface ArchiveFacetSpec {
  /** Facets this surface offers, in bar order. Anything absent is ABSENT —
   *  not disabled. A control you cannot use is worse than no control. */
  facets: readonly ArchiveFacet[];
  /**
   * Which timestamp `time` compares. Surfaces genuinely differ: an archive
   * filters on when the stream ended, `/history` on when the viewer watched
   * it. Same `?range=` param, different column — declared here rather than
   * left for each page to infer, because inferring it is how the two quietly
   * drift apart.
   */
  timeBasis: 'ended' | 'watched';
  pager: CollectionPagerMode;
}

/**
 * `/streams` — one page for every browsable stream, split by a status
 * segment instead of by route. The three statuses share a bar and a URL
 * vocabulary so a viewer can flip Live → Past without losing the game or
 * member they narrowed to; what differs per status is which facets make
 * sense, and that is what the three specs below encode.
 *
 * `past` is the canonical, segment-less form (`/streams`) because the
 * archive is the bulk of the data and the surface most links point at; the
 * others take a segment (`/streams/live`, `/streams/upcoming`).
 */
export type StreamsStatus = 'live' | 'upcoming' | 'past';
export const STREAMS_STATUSES: readonly StreamsStatus[] = ['live', 'upcoming', 'past'];

/** The full archive vocabulary, `game` included — a facet here where the
 *  retired `/category?game=` page had it as its identity. Offset pages: the
 *  set is stable. */
export const STREAMS_PAST_FACETS: ArchiveFacetSpec = {
  facets: ['game', 'time', 'platform', 'member', 'branch', 'dur', 'flag', 'sort'],
  timeBasis: 'ended',
  pager: 'pages',
};

/**
 * Upcoming: no `time` (the horizon is the page's identity), no `sort` (the
 * order IS the start time), no `dur`/`flag` (a stream that has not happened
 * has no length and no subtitles). Numbered pages use the existing
 * count and deterministic start-time/id order. `member` is offered (the old `/filter/upcoming` had none) so
 * a member narrowed on the past tab survives the flip.
 */
export const STREAMS_UPCOMING_FACETS: ArchiveFacetSpec = {
  facets: ['game', 'platform', 'member', 'branch'],
  timeBasis: 'ended',
  pager: 'pages',
};

/** Live: the same shape as upcoming, but the set moves under the viewer so
 *  there is nothing to paginate. */
export const STREAMS_LIVE_FACETS: ArchiveFacetSpec = {
  facets: ['game', 'platform', 'member', 'branch'],
  timeBasis: 'ended',
  pager: 'none',
};

export function streamsFacetSpec(status: StreamsStatus): ArchiveFacetSpec {
  switch (status) {
    case 'live':
      return STREAMS_LIVE_FACETS;
    case 'upcoming':
      return STREAMS_UPCOMING_FACETS;
    case 'past':
      return STREAMS_PAST_FACETS;
  }
}

/** The path a status lives at. `past` is the bare `/streams` — see above. */
export function streamsBasePath(status: StreamsStatus, locale?: Locale): string {
  const path = status === 'past' ? '/streams' : `/streams/${status}`;
  return locale ? `/${locale}${path}` : path;
}

/**
 * Resolve the optional catch-all segment of `/streams/[[...status]]`.
 *
 * No segment is the archive; `past` is accepted as an alias so a hand-typed
 * `/streams/past` works, but the page should canonicalise links to the bare
 * path — two URLs for one page is two CDN entries. Anything else, including
 * a second segment, is `null` so the page can 404 rather than silently
 * showing the archive under a URL that claims to be something else. Matching
 * is exact and case-sensitive for the same one-URL-per-page reason.
 */
export function parseStreamsStatus(
  segments: readonly string[] | undefined,
): StreamsStatus | null {
  if (segments === undefined || segments.length === 0) return 'past';
  if (segments.length !== 1) return null;
  const [segment] = segments;
  return STREAMS_STATUSES.find((s) => s === segment) ?? null;
}

/**
 * The same selection, re-expressed for another status tab.
 *
 * Every facet the target status does not offer is reset to its default —
 * not merely dropped from the URL, because the state feeds `buildArchiveHref`
 * and a stale `sort=long` would otherwise ride along onto a tab whose spec
 * would then discard it at parse time, leaving the link and the page
 * disagreeing about what was selected. Shared facets (game, platform, branch,
 * members) carry over: they are the reason the tabs share a bar. Page always
 * resets, for the same reason `withArchiveFilter` resets it.
 *
 * Driven by the spec rather than a hand-written list, so a facet added to
 * one status later cannot be forgotten here.
 */
export function forStreamsStatus(
  state: ArchiveFilterState,
  status: StreamsStatus,
): ArchiveFilterState {
  const spec = streamsFacetSpec(status);
  const keep = (facet: ArchiveFacet) => offers(spec, facet);
  return {
    range: keep('time') ? state.range : null,
    year: keep('time') ? state.year : null,
    from: keep('time') ? state.from : null,
    to: keep('time') ? state.to : null,
    platform: keep('platform') ? state.platform : null,
    branch: keep('branch') ? state.branch : null,
    game: keep('game') ? state.game : null,
    members: keep('member') ? state.members : [],
    durations: keep('dur') ? state.durations : [],
    flags: keep('flag') ? state.flags : [],
    sort: keep('sort') ? state.sort : 'new',
    page: 1,
  };
}

/**
 * `/favorites` is a three-bucket dashboard (live / upcoming / recent), not a
 * single list — so it takes the FEED facets, not the archive ones. Time,
 * length, markers and sort have no coherent meaning applied across three
 * buckets at once ("sort by longest" — of which bucket?). `member` does: it
 * narrows every bucket the same way.
 */
export const FAVORITES_FACETS: ArchiveFacetSpec = {
  facets: ['game', 'platform', 'branch', 'member'],
  timeBasis: 'ended',
  pager: 'none',
};

/** `/history` — a real ordered archive, but `time` means when YOU watched. */
export const HISTORY_FACETS: ArchiveFacetSpec = {
  facets: ['time', 'platform', 'member', 'sort'],
  timeBasis: 'watched',
  pager: 'pages',
};

/**
 * Playlists declare nothing. Their order is authored content, not a viewer
 * preference — offering sort here would destroy what the page is. It takes
 * the shared chrome and the card vocabulary, and no controls at all.
 */
export const PLAYLIST_FACETS: ArchiveFacetSpec = {
  facets: [],
  timeBasis: 'ended',
  pager: 'none',
};

function offers(spec: ArchiveFacetSpec | undefined, facet: ArchiveFacet): boolean {
  return spec === undefined || spec.facets.indexOf(facet) >= 0;
}

type RawParams = Record<string, string | string[] | undefined>;

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/** Split a `a,b,c` param, preserving the declared option order so two URLs
 *  selecting the same set produce the same canonical string. */
function readSet<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
): T[] {
  if (!raw) return [];
  const picked = new Set(raw.split(',').map((s) => s.trim()).filter(Boolean));
  return allowed.filter((o) => picked.has(o));
}

/**
 * Ceiling on `?member=`. The roster is ~33 channels, so this never binds in
 * practice; it exists because the list reaches SQL twice — once as an IN
 * list, and once as one aggregate column per member in the empty-result
 * recovery query — and neither should be sized by a hand-typed URL.
 */
export const MAX_ARCHIVE_MEMBERS = 40;

/**
 * Upper bound on `?page=`. The page number becomes an OFFSET, and postgres.js
 * serialises a number with `String()`: 300000000000000000 is out of bigint
 * range and 22+ digits arrive as `3.6e+22` — either way the statement
 * fails after a round-trip. 10,000 pages is a 360k-row set at the largest
 * page size in use, ten times the whole archive; a page past the end of
 * the real set still renders (as an empty page with the pager, not an
 * error).
 */
export const MAX_ARCHIVE_PAGE = 10_000;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** `YYYY-MM-DD` that is also a real calendar date (rejects `2026-02-31`). */
function readIsoDate(raw: string | undefined): string | null {
  if (!raw || !ISO_DATE.test(raw)) return null;
  const d = new Date(`${raw}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10) === raw ? raw : null;
}

/**
 * Parse the query string into filter state. Every field is validated — an
 * unparseable value is dropped rather than 400ing, because these URLs get
 * hand-edited and shared, and a stale `?sort=peak` from an older build should
 * degrade to the default rather than break the page.
 *
 * Pass the surface's `spec` and anything it does not declare is dropped too,
 * so a stray `?range=` on the live tab cannot reach a query that has no
 * control for it. Omit the spec to accept every facet.
 */
export function parseArchiveFilters(
  params: RawParams,
  spec?: ArchiveFacetSpec,
): ArchiveFilterState {
  const rawRange = first(params.range);
  const range = ARCHIVE_RANGES.find((r) => r === rawRange) ?? null;

  const rawYear = first(params.year);
  const yearNum = rawYear ? Number.parseInt(rawYear, 10) : NaN;
  // 2018 predates every roster channel; the upper bound keeps a typo'd
  // `?year=20260` from reaching the query as a valid-looking int.
  const year =
    Number.isInteger(yearNum) && yearNum >= 2018 && yearNum <= 2100 ? yearNum : null;

  const from = readIsoDate(first(params.from));
  const to = readIsoDate(first(params.to));
  // A half-open custom range is ambiguous ("since" or "until"?) and the bar
  // never emits one. Treat it as absent so the next-most-specific time filter
  // — year, then range — takes over.
  const hasCustom = from !== null && to !== null && from <= to;

  const rawPlatform = first(params.platform)?.toLowerCase();
  const platform: ArchivePlatform | null =
    rawPlatform === 'youtube' || rawPlatform === 'twitch' ? rawPlatform : null;

  const rawBranch = first(params.branch)?.toUpperCase();
  const branch: ArchiveBranch | null =
    rawBranch === 'JP' || rawBranch === 'EN' ? rawBranch : null;

  // The one free-text param. It is bound as a parameter (never spliced), so
  // the only thing to strip is what Postgres refuses outright: a NUL or
  // other C0 control byte in a text bind fails the whole statement, and
  // `'\u0000'.trim()` is not empty.
  const rawGame = first(params.game)?.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  const game = rawGame ? rawGame.slice(0, 120) : null;

  const members = (first(params.member) ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    // Slugs are `[a-z0-9-]` by construction (see seed-vspo). Anything else is
    // junk and would only widen the IN list.
    .filter((s) => /^[a-z0-9-]{1,64}$/.test(s));

  const rawSort = first(params.sort);
  const sort = ARCHIVE_SORTS.find((s) => s === rawSort) ?? 'new';

  const pageNum = Number.parseInt(first(params.page) ?? '1', 10);
  const page = Number.isFinite(pageNum) && pageNum > 0 ? Math.min(pageNum, MAX_ARCHIVE_PAGE) : 1;

  const wantsTime = offers(spec, 'time');
  return {
    // Precedence, most specific first: an explicit custom range wins over a
    // year, which wins over a rolling window. Only one reaches the query.
    range: !wantsTime || hasCustom || year !== null ? null : range,
    year: !wantsTime || hasCustom ? null : year,
    from: wantsTime && hasCustom ? from : null,
    to: wantsTime && hasCustom ? to : null,
    platform: offers(spec, 'platform') ? platform : null,
    branch: offers(spec, 'branch') ? branch : null,
    game: offers(spec, 'game') ? game : null,
    members: offers(spec, 'member')
      ? Array.from(new Set(members)).slice(0, MAX_ARCHIVE_MEMBERS)
      : [],
    durations: offers(spec, 'dur') ? readSet(first(params.dur), ARCHIVE_DURATIONS) : [],
    flags: offers(spec, 'flag') ? readSet(first(params.flag), ARCHIVE_FLAGS) : [],
    sort: offers(spec, 'sort') ? sort : 'new',
    page,
  };
}

/** True when anything other than the default sort is set — i.e. the archive
 *  the viewer is looking at is narrower than the whole category. */
export function hasArchiveFilters(s: ArchiveFilterState): boolean {
  return (
    s.range !== null ||
    s.year !== null ||
    s.from !== null ||
    s.platform !== null ||
    s.branch !== null ||
    s.game !== null ||
    s.members.length > 0 ||
    s.durations.length > 0 ||
    s.flags.length > 0
  );
}

/**
 * Serialize state back into a URL. `extra` carries the params that own the
 * page rather than the filter (`cursor` on the upcoming tab, nothing on
 * `/history`), and is written first so it stays the readable head of the
 * query string.
 *
 * Defaults are omitted, so an unfiltered archive is a bare path and two
 * routes to the same selection produce the same URL — which is what lets the
 * Next.js router and the CDN treat them as one entry.
 */
export function buildArchiveHref(
  basePath: string,
  state: ArchiveFilterState,
  extra?: Record<string, string | undefined>,
): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(extra ?? {})) if (v) p.set(k, v);
  if (state.from && state.to) {
    p.set('from', state.from);
    p.set('to', state.to);
  } else if (state.year !== null) {
    p.set('year', String(state.year));
  } else if (state.range) {
    p.set('range', state.range);
  }
  if (state.game) p.set('game', state.game);
  if (state.platform) p.set('platform', state.platform);
  if (state.branch) p.set('branch', state.branch.toLowerCase());
  if (state.members.length > 0) p.set('member', state.members.join(','));
  if (state.durations.length > 0) p.set('dur', state.durations.join(','));
  if (state.flags.length > 0) p.set('flag', state.flags.join(','));
  if (state.sort !== 'new') p.set('sort', state.sort);
  if (state.page > 1) p.set('page', String(state.page));
  const qs = p.toString();
  return qs ? `${basePath}?${qs}` : basePath;
}

/**
 * Apply a patch and reset to page 1. Every control on the bar goes through
 * here: changing what you're looking at while staying on page 7 of the old
 * result set is never what was meant, and with a narrower filter that page
 * usually doesn't exist.
 */
export function withArchiveFilter(
  state: ArchiveFilterState,
  patch: Partial<ArchiveFilterState>,
): ArchiveFilterState {
  return { ...state, ...patch, page: patch.page ?? 1 };
}

/** Toggle one value of a multi-select facet, preserving declared order. */
export function toggleArchiveValue<T extends string>(
  current: readonly T[],
  value: T,
  allowed: readonly T[],
): T[] {
  const next = new Set(current);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return allowed.filter((o) => next.has(o));
}

/**
 * Clear just the time filter, whichever of the three shapes is active.
 * Spelled out because "no time filter" is three nulls, and missing one of
 * them leaves a stale `?year=` riding along behind a rolling window.
 */
export const CLEAR_ARCHIVE_TIME: Pick<
  ArchiveFilterState,
  'range' | 'year' | 'from' | 'to'
> = { range: null, year: null, from: null, to: null };

export interface CategoryFacetMember {
  slug: string;
  displayName: string;
  avatarUrl: string | null;
  country: string | null;
  count: number;
}

/**
 * Every number the bar's dropdowns show. Lives here rather than beside the
 * query that produces it so the `'use client'` bar can import the shape
 * without a type-only edge into the Drizzle module.
 *
 * These describe the WHOLE collection, not the current selection — see
 * `archiveFacetCounts` in `queries.ts` for why.
 */
export interface CategoryFacetCounts {
  total: number;
  ranges: Record<ArchiveRange, number>;
  /** Descending, so the newest year leads the year list. */
  years: { year: number; count: number }[];
  platforms: Record<ArchivePlatform, number>;
  branches: Record<ArchiveBranch, number>;
  /** Descending by count — the members who actually stream this category. */
  members: CategoryFacetMember[];
  durations: Record<ArchiveDuration, number>;
  /**
   * `null` means "deliberately not counted", not zero — see
   * `archiveFacetCounts`. The bar renders those options without a number
   * rather than showing a wrong one.
   */
  flags: Record<ArchiveFlag, number | null>;
}

/**
 * One entry of the `game` facet's option list. `value` is what goes in
 * `?game=` and `label` what the viewer reads — they differ for type
 * categories (`雑談` carries a per-locale label) and agree for LLM game
 * names, which are their own display form. `count` is the archive size,
 * absent for options the page prepends without counting.
 *
 * Shaped here, next to `CategoryFacetMember`, for the same reason: the
 * `'use client'` bar needs the type without a type-only edge into Drizzle.
 */
export interface ArchiveGameOption {
  value: string;
  label: string;
  count?: number;
}

export const EMPTY_FACET_COUNTS: CategoryFacetCounts = {
  total: 0,
  ranges: { '3d': 0, '7d': 0, '1m': 0, '3m': 0, '6m': 0, '1y': 0 },
  years: [],
  platforms: { youtube: 0, twitch: 0 },
  branches: { JP: 0, EN: 0 },
  members: [],
  durations: { short: 0, mid: 0, long: 0 },
  flags: { sub: 0, collab: 0, clip: null },
};

type ArchiveTokenKind =
  | 'time'
  | 'game'
  | 'platform'
  | 'branch'
  | 'member'
  | 'duration'
  | 'flag';

/**
 * One applied condition, with the state that drops just it.
 *
 * This is the spine of two features that have to agree: the removable tokens
 * under the bar, and the "drop one and you get results" recovery on an empty
 * result. Both need the same list and the same per-condition undo, and
 * deriving them separately is how the ✕ on a token and the suggestion below
 * it end up disagreeing about what "remove Twitch" means.
 *
 * `value` is the raw token (a slug, a flag key, a year) — the caller turns it
 * into a label, because member names come from the database and everything
 * else comes from the dictionary.
 */
interface ArchiveToken {
  /** Stable within one state — safe as a React key and as a column alias. */
  id: string;
  kind: ArchiveTokenKind;
  value: string;
  /** The same filters with this one condition lifted. */
  without: ArchiveFilterState;
}

/**
 * Every applied condition, in the order the bar presents them. The time
 * filter contributes at most one token whichever of its three shapes is set —
 * a custom range is one condition, not two.
 */
export function listArchiveTokens(state: ArchiveFilterState): ArchiveToken[] {
  const tokens: ArchiveToken[] = [];
  const push = (
    kind: ArchiveTokenKind,
    value: string,
    patch: Partial<ArchiveFilterState>,
  ) => {
    tokens.push({
      id: `${kind}:${value}`,
      kind,
      value,
      without: withArchiveFilter(state, patch),
    });
  };

  if (state.from && state.to) push('time', `${state.from}~${state.to}`, CLEAR_ARCHIVE_TIME);
  else if (state.year !== null) push('time', String(state.year), CLEAR_ARCHIVE_TIME);
  else if (state.range) push('time', state.range, CLEAR_ARCHIVE_TIME);

  if (state.game) push('game', state.game, { game: null });
  if (state.platform) push('platform', state.platform, { platform: null });
  if (state.branch) push('branch', state.branch, { branch: null });
  for (const slug of state.members) {
    push('member', slug, { members: state.members.filter((m) => m !== slug) });
  }
  for (const d of state.durations) {
    push('duration', d, { durations: state.durations.filter((x) => x !== d) });
  }
  for (const f of state.flags) {
    push('flag', f, { flags: state.flags.filter((x) => x !== f) });
  }
  return tokens;
}

export const ARCHIVE_PLATFORM_NAMES: Record<ArchivePlatform, string> = {
  youtube: 'YouTube',
  twitch: 'Twitch',
};

/** The `translate`-shaped callback both the bar (via `useI18n`) and a server
 *  page (via `translate(locale, …)`) can supply. */
type ArchiveTranslate = (
  key: TranslationKey,
  values?: Record<string, string | number>,
) => string;

/** The active time filter as one label, or null when the archive is unbounded. */
export function describeArchiveTime(
  state: ArchiveFilterState,
  t: ArchiveTranslate,
): string | null {
  if (state.from && state.to) return `${state.from} → ${state.to}`;
  if (state.year !== null) return t('filter.year', { year: state.year });
  if (state.range) return t(ARCHIVE_RANGE_LABELS[state.range]);
  return null;
}

/**
 * One condition, as the viewer reads it. Member names come from the database
 * (hence `members`), game labels from the page's option list (hence `games`,
 * optional because surfaces without a game facet have no list to pass),
 * everything else from the dictionary.
 *
 * Shared by the token row and the empty-result recovery so the ✕ on a token
 * and the "drop this" suggestion below it always name the same thing.
 */
export function archiveTokenLabel(
  token: ArchiveToken,
  members: readonly CategoryFacetMember[],
  t: ArchiveTranslate,
  games?: readonly ArchiveGameOption[],
): string {
  switch (token.kind) {
    case 'time': {
      if (token.value.includes('~')) return token.value.replace('~', ' → ');
      const range = ARCHIVE_RANGES.find((r) => r === token.value);
      if (range) return t(ARCHIVE_RANGE_LABELS[range]);
      return t('filter.year', { year: token.value });
    }
    case 'game':
      // A type category (`雑談`) has a per-locale label the option list
      // carries; an LLM game name is its own display form, so the raw value
      // is the right fallback when the list is absent or does not know it.
      return games?.find((g) => g.value === token.value)?.label ?? token.value;
    case 'platform':
      return ARCHIVE_PLATFORM_NAMES[token.value === 'twitch' ? 'twitch' : 'youtube'];
    case 'branch':
      return t(token.value === 'JP' ? 'filter.branchJp' : 'filter.branchEn');
    case 'member':
      return members.find((m) => m.slug === token.value)?.displayName ?? token.value;
    case 'duration': {
      const d = ARCHIVE_DURATIONS.find((x) => x === token.value);
      return d ? t(ARCHIVE_DURATION_LABELS[d]) : token.value;
    }
    case 'flag': {
      const f = ARCHIVE_FLAGS.find((x) => x === token.value);
      return f ? t(ARCHIVE_FLAG_LABELS[f]) : token.value;
    }
  }
}

/** State with every filter lifted, keeping the sort the viewer chose. */
export function clearArchiveFilters(state: ArchiveFilterState): ArchiveFilterState {
  return withArchiveFilter(state, {
    ...CLEAR_ARCHIVE_TIME,
    platform: null,
    branch: null,
    game: null,
    members: [],
    durations: [],
    flags: [],
  });
}

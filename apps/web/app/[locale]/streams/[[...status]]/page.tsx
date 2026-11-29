import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import {
  countFeedStreams,
  getArchiveDropCounts,
  getArchiveFacetCounts,
  getArchiveTotal,
  listArchiveGameOptions,
  listArchiveStreams,
  listLiveStreams,
  listUpcomingStreams,
} from '@/lib/streams/queries';
import { getStreamCollaboratorBriefs } from '@/lib/collaborators/queries';
import { ArchiveFilterBar } from '@/components/archive-filter-bar';
import {
  CollectionEmpty,
  CollectionHeader,
  CollectionPager,
  CollectionRescue,
} from '@/components/collection';
import { ConsoleGrid } from '@/components/console/grid';
import { ConsolePageShell } from '@/components/console/page-shell';
import { serializeStream, type ConsoleRowVariant } from '@/components/console/types';
import {
  archiveTokenLabel,
  buildArchiveHref,
  clearArchiveFilters,
  forStreamsStatus,
  hasArchiveFilters,
  listArchiveTokens,
  parseArchiveFilters,
  parseStreamsStatus,
  streamsBasePath,
  streamsFacetSpec,
  withArchiveFilter,
  type ArchiveFilterState,
  type ArchiveGameOption,
  type StreamsStatus,
} from '@/lib/streams/archive-filters';
import {
  TYPE_CATEGORIES,
  canonicalCategoryValue,
  getCategoryLabel,
} from '@/lib/streams/categories';
import { UPCOMING_HORIZON_DAYS, UPCOMING_HORIZON_HOURS } from '@/lib/streams/horizons';
import { translate, type Locale, type TranslationKey } from '@/lib/i18n';
import { localeFromParams } from '@/lib/i18n-route';
import { tFor } from '@/lib/i18n-server';
import { getRouteAlternates } from '@/lib/site-meta';
import { ScheduleTimetable } from '@/components/schedule-timetable';
import { StreamsTabs } from './_tabs';
import './streams.css';

/**
 * `/streams` — every browsable stream on one page, split by a status
 * segment: `/streams/live`, `/streams/upcoming`, and the bare `/streams`
 * for the archive. Replaces `/filter/{live,recent,upcoming}`, the
 * `?game=` half of `/category`, and `/channel/[slug]/archive`, which were
 * four pages offering four subsets of the same filter vocabulary; the old
 * URLs 308 here from middleware (see `lib/public-paths.ts`).
 *
 * The three statuses share `<ArchiveFilterBar>` and the `ArchiveFilterState`
 * URL contract, so a viewer can flip Past → Live without losing the game or
 * member they narrowed to. What differs is which facets each status offers
 * (`streamsFacetSpec`) and how it paginates: archive and upcoming use
 * numbered pages; the live set is shown together.
 *
 * Locale comes from the `[locale]` segment, never from cookies or the
 * session: this route is TEMP-UNCACHE CDN-cached for the unfiltered URLs
 * (see `lib/cdn-temp-uncache-headers.mjs`), and one `cookies()` read
 * anywhere in the tree would bake a viewer's state into HTML every viewer
 * shares.
 */

export const dynamic = 'force-dynamic';

// Blast-radius cap matching /, /channel/[slug] and /watch: without it the
// route inherits the platform default (300s), and one stuck render pins a
// function slot for five minutes.
export const maxDuration = 20;

/** Archive rows per numbered page. */
const PAGE_SIZE = 36;
/** Live has no pager — this is the whole set, capped. */
const LIVE_LIMIT = 60;
/** Upcoming rows per page; its existing tab badge supplies the total. */
const UPCOMING_PAGE_SIZE = 60;
/** How many "drop this one" rows the empty state offers at most. */
const MAX_RESCUE_SUGGESTIONS = 8;

const TAB_LABEL_KEYS: Record<StreamsStatus, TranslationKey> = {
  live: 'streams.tabLive',
  upcoming: 'streams.tabUpcoming',
  past: 'streams.tabPast',
};

/** The page heading names the tab you are on — one page, three views. */
const TITLE_KEYS: Record<StreamsStatus, TranslationKey> = {
  live: 'streams.titleLive',
  upcoming: 'streams.titleUpcoming',
  past: 'streams.titlePast',
};

const GRID_VARIANT: Record<StreamsStatus, ConsoleRowVariant> = {
  live: 'live',
  upcoming: 'upcoming',
  past: 'recent',
};

interface Props {
  params: Promise<{ locale: string; status?: string[] }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * The selection reduced to the facets all three statuses offer — game,
 * platform, branch, member. `live` offers exactly that set, so re-expressing
 * the state for it strips everything else (and normalises sort/page, which
 * keeps the cache key of the count below stable across viewers).
 */
function sharedFacetsOnly(filters: ArchiveFilterState): ArchiveFilterState {
  return forStreamsStatus(filters, 'live');
}

/** True when a facet only the past tab offers is narrowing the archive. */
function hasPastOnlyFacets(f: ArchiveFilterState): boolean {
  return (
    f.range !== null ||
    f.year !== null ||
    f.from !== null ||
    f.durations.length > 0 ||
    f.flags.length > 0
  );
}

/**
 * Parse the query for a status, folding `?game=` aliases onto one value so
 * `?game=雑談` and `?game=chat` select the same rows and the same cache
 * entry. Done in-place rather than by redirecting: the page is
 * `force-dynamic` under a layout that streams its shell first, so a
 * `redirect()` here would land after the response has begun.
 */
function readFilters(
  sp: Record<string, string | string[] | undefined>,
  status: StreamsStatus,
): ArchiveFilterState {
  const parsed = parseArchiveFilters(sp, streamsFacetSpec(status));
  return parsed.game ? { ...parsed, game: canonicalCategoryValue(parsed.game) } : parsed;
}

/**
 * The game facet's option list: the localised stream types first, then the
 * archive's top games by count. The active value is appended when neither
 * knows it — the long tail of one-off games is reachable through `?game=`
 * (a card chip, a search hit) and must still show as the selected option.
 *
 * Every option's `value` is its canonical form (`canonicalCategoryValue`),
 * the same fold `readFilters` applies to `?game=`. The archive query hands
 * back DB spellings (`Apex Legends`), the URL carries the curated slug
 * (`apex`); without the fold the picker would list the counted spelling and
 * the selected slug as two rows and neither would read as the other.
 */
function gameOptionsFor(
  games: readonly ArchiveGameOption[],
  active: string | null,
  locale: Locale,
): ArchiveGameOption[] {
  const seen = new Set<string>();
  const options: ArchiveGameOption[] = [];
  for (const c of TYPE_CATEGORIES) {
    seen.add(c.value);
    options.push({ value: c.value, label: getCategoryLabel(c.value, locale) });
  }
  for (const g of games) {
    const value = canonicalCategoryValue(g.value);
    // Two DB spellings folding onto one canonical value (or onto a stream
    // type) keep the first, largest-count row; the query already sorts by
    // count so nothing better is being dropped.
    if (seen.has(value)) continue;
    seen.add(value);
    options.push({
      value,
      label: value === g.value ? g.label : getCategoryLabel(value, locale),
      count: g.count,
    });
  }
  if (active && !seen.has(active)) {
    options.push({ value: active, label: getCategoryLabel(active, locale) });
  }
  return options;
}

/** The same options with their archive counts dropped — for the tabs whose
 *  rows are not the archive, where those numbers would simply be wrong. */
function uncounted(options: readonly ArchiveGameOption[]): ArchiveGameOption[] {
  return options.map(({ value, label }) => ({ value, label }));
}

export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const { status: segments } = await params;
  const status = parseStreamsStatus(segments);
  if (!status) return {};
  const [locale, sp] = await Promise.all([localeFromParams(params), searchParams]);
  const filters = readFilters(sp, status);
  const tab = translate(locale, TAB_LABEL_KEYS[status]);
  const unfiltered = Object.keys(sp).length === 0;
  // The bare upcoming tab is the page that answers a schedule search
  // (ぶいすぽ 配信予定), so it names the group and the schedule. Faceted views
  // and the other tabs keep the tab label (validation/seo-metadata.md).
  const title = filters.game
    ? `${getCategoryLabel(filters.game, locale)} · ${tab}`
    : status === 'upcoming' && unfiltered
      ? translate(locale, 'streams.metaTitleUpcoming')
      : tab;
  // Only the unfiltered URL is canonical: a faceted twin is a view of this
  // page, not a page of its own, and must not claim the alternates. Twins are
  // also `noindex, nofollow`: every facet option and every numbered page is a
  // real link and a full serverless render, and a crawler walking
  // `?page=1..N` × facets is the Fluid CPU shape the Sep 5 Amazonbot crawl
  // had (see docs/agent-context). The bare URLs stay indexable; `/streams`
  // and `/streams/upcoming` are also sitemap entries (`lib/seo-entry-routes.mjs`
  // — `/streams/live` is deliberately not one, like `/filter/live` before it).
  return {
    title,
    description: translate(locale, status === 'upcoming' ? 'streams.metaDescriptionUpcoming' : 'streams.metaDescription'),
    ...(unfiltered
      ? { alternates: getRouteAlternates(streamsBasePath(status), locale) }
      : { robots: { index: false, follow: false } }),
  };
}

export default async function StreamsPage({ params, searchParams }: Props) {
  const { status: segments } = await params;
  const status = parseStreamsStatus(segments);
  if (!status) notFound();

  const [locale, sp] = await Promise.all([localeFromParams(params), searchParams]);
  const t = tFor(locale);
  const spec = streamsFacetSpec(status);
  const filters = readFilters(sp, status);
  const basePath = streamsBasePath(status, locale);
  if (status === 'upcoming' && sp.cursor) redirect(buildArchiveHref(basePath, filters));
  const nf = new Intl.NumberFormat(locale);

  // What the feed queries (live / upcoming and their counts) can honour: the
  // facets every status shares. The archive queries take the whole state.
  const shared = {
    gameFilter: filters.game ?? undefined,
    platformFilter: filters.platform ?? undefined,
    branchFilter: filters.branch ?? undefined,
    memberSlugsFilter: filters.members.length > 0 ? filters.members : undefined,
  };
  const upcomingOpts = { withinHours: UPCOMING_HORIZON_HOURS, ...shared };

  // One round of parallel cached reads (each is its own `cachedQuery`, so
  // none of them fans out inside a cache callback):
  //   - the rows for this tab;
  //   - the three tab counts, each over the shared facets only, so a badge
  //     is what the viewer will find after clicking. The Past badge is, in
  //     order of preference: the page total when the past tab is showing
  //     exactly the shared narrowing anyway; the 300s whole-archive
  //     cross-tab's total when no shared facet is set at all (the CDN-cached
  //     bare tabs and every auto-refresh tick on them — a badge does not
  //     need a fresh COUNT); and only otherwise its own count;
  //   - the whole-archive facet cross-tab (member roster + counts for the
  //     bar) and the top-games list, both single 300s cache entries shared
  //     by every viewer of every tab.
  // Counts are keyed on the narrowing only: `page` and `sort` never change a
  // COUNT, so they are normalised out of the state handed to `getArchiveTotal`
  // — otherwise every numbered page and every sort order would run and store
  // its own copy of the same number.
  const sharedOnly = sharedFacetsOnly(filters);
  const pastIsShared = status === 'past' && !hasPastOnlyFacets(filters);
  const pastNeedsOwnCount = !pastIsShared && hasArchiveFilters(sharedOnly);
  const [fetched, pageTotal, liveCount, upcomingCount, pastSharedCount, facets, games] =
    await Promise.all([
      status === 'live'
        ? listLiveStreams({ limit: LIVE_LIMIT, ...shared })
        : status === 'upcoming'
          ? listUpcomingStreams({
              limit: UPCOMING_PAGE_SIZE,
              offset: (filters.page - 1) * UPCOMING_PAGE_SIZE,
              ...upcomingOpts,
            })
          : listArchiveStreams({
              limit: PAGE_SIZE,
              offset: (filters.page - 1) * PAGE_SIZE,
              filters,
            }),
      status === 'past' ? getArchiveTotal(withArchiveFilter(filters, { sort: 'new' })) : null,
      countFeedStreams('live', shared),
      countFeedStreams('upcoming', upcomingOpts),
      pastNeedsOwnCount ? getArchiveTotal(sharedOnly) : null,
      getArchiveFacetCounts(),
      listArchiveGameOptions(),
    ]);

  const rows = fetched;
  const pageSize = status === 'upcoming' ? UPCOMING_PAGE_SIZE : PAGE_SIZE;
  const pageLimit = status === 'live' ? LIVE_LIMIT : pageSize;
  const rawTotal =
    status === 'past' ? (pageTotal ?? 0) : status === 'live' ? liveCount : upcomingCount;
  // Separate row/count caches can briefly disagree on page 1 when a small
  // bucket shrinks (e.g. a scheduled stream goes live). Clamp the page-1
  // display count to the fetched slice whenever rows.length < pageLimit.
  const total =
    filters.page === 1 && rows.length > 0 && rows.length < pageLimit
      ? rows.length
      : rawTotal;
  const counts: Record<StreamsStatus, number> = {
    live: status === 'live' ? total : liveCount,
    upcoming: status === 'upcoming' ? total : upcomingCount,
    past: pastIsShared ? total : (pastSharedCount ?? facets.total),
  };

  // Brief lookup (LLM-approved roster + same-event co-broadcasts + approved
  // external streamers + Source-C fallback) — same pipeline as the home and
  // channel feeds, so the collab pill and its popover match those surfaces.
  const briefs =
    rows.length > 0
      ? await getStreamCollaboratorBriefs(rows.map((s) => s.id))
      : new Map<string, never[]>();
  const pageRows = rows.map((s) => {
    const b = briefs.get(s.id) ?? [];
    return { ...serializeStream(s), collabCount: b.length, collabBriefs: b };
  });

  const gameOptions = gameOptionsFor(games, filters.game, locale);
  // The bar's numbers describe the WHOLE archive (see `getArchiveFacetCounts`),
  // which is only honest on the past tab; live and upcoming get the roster
  // and the category list without counts rather than with wrong ones.
  const barFacets =
    status === 'past'
      ? { ...facets, games: gameOptions, membersCounted: true }
      : { members: facets.members, games: uncounted(gameOptions), membersCounted: false };

  // Only when a filtered archive came back empty: for each applied
  // condition, how many rows lifting just that one would return. One extra
  // scan, and only on the page where the viewer is otherwise stuck.
  //
  // Candidates that KEEP the `clip` marker are left out. Inside a
  // `COUNT(*) FILTER` the clip EXISTS cannot become a semi-join, so the
  // planner probes clip_video once per archive row (~0.28 ms × ~31k rows —
  // see `archiveFacetCounts`, which drops the clip count for the same
  // reason); that is past `cachedQuery`'s 5s soft deadline, which then runs
  // the scan a second time. The candidate that drops the marker itself has
  // no clip arm and stays — it is also the suggestion most likely to help.
  const candidates =
    status === 'past'
      ? listArchiveTokens(filters)
          .filter((token) => !token.without.flags.includes('clip'))
          .slice(0, MAX_RESCUE_SUGGESTIONS)
      : [];
  const isDeadEnd = status === 'past' && total === 0 && candidates.length > 0;
  const dropCounts = isDeadEnd
    ? await getArchiveDropCounts(candidates.map((token) => token.without))
    : [];
  const rescues = candidates
    .map((token, i) => ({
      token,
      label: archiveTokenLabel(token, facets.members, t, gameOptions),
      count: dropCounts[i] ?? 0,
    }))
    .filter((r) => r.count > 0)
    .sort((a, b) => b.count - a.count);

  const labels: Record<StreamsStatus, string> = {
    live: t(TAB_LABEL_KEYS.live),
    upcoming: t(TAB_LABEL_KEYS.upcoming),
    past: t(TAB_LABEL_KEYS.past),
  };
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  const pageHref = (n: number) =>
    buildArchiveHref(basePath, withArchiveFilter(filters, { page: n }));

  if (spec.pager === 'pages' && filters.page > lastPage) redirect(pageHref(lastPage));

  // Separate row/count caches can briefly disagree as the set changes.
  // Keep navigation available, but never claim an unloaded result range.
  const outOfRange = spec.pager === 'pages' && total > 0 && rows.length === 0;
  const filtered = hasArchiveFilters(filters);
  // "Match the filters" only when the viewer set some; with the bar untouched
  // a quiet hour is just a quiet hour.
  const emptyText =
    status === 'live'
      ? t(filtered ? 'filter.liveEmpty' : 'streams.emptyLive')
      : status === 'upcoming'
        ? t(filtered ? 'filter.upcomingEmptyDays' : 'streams.emptyUpcoming', {
            days: UPCOMING_HORIZON_DAYS,
          })
        : outOfRange
          ? t('pager.outOfRange')
          : filtered
            ? t('filter.zeroTitle')
            : t('streams.emptyPast');

  // One render clock for the timetable's "today" and the grid's relative
  // labels, so the two can never disagree about which day it is.
  // eslint-disable-next-line react-hooks/purity -- render clock, as below.
  const renderedAtMs = Date.now();
  // The first page of the upcoming tab opens with today's and tomorrow's
  // schedule: the view a schedule search (ぶいすぽ 配信予定) lands on. It
  // re-presents the rows above and queries nothing; later pages hold later
  // days, so they keep the grid alone.
  const showTimetable = status === 'upcoming' && filters.page === 1 && rows.length > 0;

  const pager = (
    <CollectionPager
      mode={spec.pager}
      ariaLabel={t('search.paginationAria')}
      page={filters.page}
      lastPage={lastPage}
      pageHref={pageHref}
      // No "showing X–Y" line on an out-of-range page: there is nothing
      // shown, and the pager's numbers already say where the set ends.
      {...(outOfRange ? {} : { total, pageSize })}
      locale={locale}
      prevLabel={t('pager.prev')}
      nextLabel={t('pager.next')}
      jumpLabel={t('pager.jump')}
      jumpAria={t('pager.jumpAria')}
      jumpGo={t('pager.jumpGo')}
      gapLabel={t('pager.gap')}
      pageAria={(n) => t('pager.pageAria', { page: n })}
      rangeLabel={(from, to, count) => t('pager.range', { from, to, total: count })}
    />
  );

  return (
    <ConsolePageShell
      crumb={[{ label: t('nav.explore'), href: '/' }, { label: t(TITLE_KEYS[status]) }]}
      title={t(TITLE_KEYS[status])}
      breadcrumbAriaLabel={t('breadcrumb.aria')}
    >
      <StreamsTabs
        active={status}
        filters={filters}
        counts={counts}
        labels={labels}
        ariaLabel={t('streams.tabsAria')}
        locale={locale}
      />

      {showTimetable && <ScheduleTimetable rows={pageRows} nowMs={renderedAtMs} locale={locale} />}

      <section className="ts-section">
        {/* The count is the size of the whole matching set, not this page's
            row count. Live says out loud that its number is a snapshot of a
            set that moves. */}
        <CollectionHeader
          title={labels[status]}
          count={total}
          live={status === 'live'}
          locale={locale}
        />

        <ArchiveFilterBar basePath={basePath} state={filters} spec={spec} facets={barFacets} />

        {rows.length === 0 ? (
          <CollectionEmpty message={emptyText}>
            {rescues.length > 0 && (
              <CollectionRescue
                heading={t('filter.zeroHint')}
                rows={rescues.map(({ token, label: name, count }) => ({
                  key: token.id,
                  href: buildArchiveHref(basePath, token.without),
                  label: t('filter.zeroDrop', { name }),
                  count: t('filter.zeroCount', { count: nf.format(count) }),
                }))}
              />
            )}
            {filtered && (
              <Link
                href={buildArchiveHref(basePath, clearArchiveFilters(filters))}
                prefetch={false}
                className="ts-btn ts-btn--ghost ts-btn--sm"
              >
                {t('filter.clearAllShort')}
              </Link>
            )}
            {outOfRange && pager}
          </CollectionEmpty>
        ) : (
          <>
            {/* The grid ages its "N minutes ago" labels against render time;
                carried over from the pages this replaced, where it has always
                been the render clock. */}
            <ConsoleGrid variant={GRID_VARIANT[status]} rows={pageRows} renderedAtMs={renderedAtMs} />
            {pager}
          </>
        )}
      </section>
    </ConsolePageShell>
  );
}

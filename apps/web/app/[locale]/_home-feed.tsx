import { Suspense } from 'react';
import Link from 'next/link';
import {
  listHomeFeedSnapshot,
  HOME_FEED_LIMITS as HOME_LIMITS,
  getPollFreshness,
} from '@/lib/streams/queries';
import type { StreamCardRow } from '@/lib/streams/card-projection';
import { getStreamCollaboratorBriefs } from '@/lib/collaborators/queries';
import { OngoingEventRail } from './_ongoing-event-rail';
import { HomeIntroStrip } from '@/components/home-intro-strip';
import { StaleBanner } from '@/components/stale-banner';
import { FeedCategories, type FeedCategoryId } from '@/components/feed-categories';
import { HomeFeedSnapshot } from '@/components/home-feed-snapshot';
import { ConsolePageShell } from '@/components/console/page-shell';
import { ConsoleHero } from '@/components/console/hero';
import { ConsoleGrid } from '@/components/console/grid';
import { serializeStream, type ConsoleStreamRow } from '@/components/console/types';
import type { Locale } from '@/lib/i18n';
import { translate } from '@/lib/i18n';
import { tFor } from '@/lib/i18n-server';
import { withOptionalDataDeadline } from '@/lib/optional-data-deadline';
import { withHomeReadDeadline } from './_home-deadline';
import { buildFeedHref } from '@/lib/streams/game-filters';
import { ClearBranchLink } from '@/components/clear-branch-link';

interface FilterOpts {
  branchFilter: 'JP' | 'EN' | undefined;
  gameFilter: string | undefined;
}

/**
 * Below this many live streams, Live and Upcoming stop being two tabs and
 * become one panel — live cards first, then the schedule under its own
 * heading (see `<FeedCategories merged>`).
 *
 * VSpo's day has long stretches — JP mornings, most of the EN overlap — where
 * one or two members are on air and the rest of the page is a tab the visitor
 * has to know to press. Five is roughly a filled first row at the widest
 * grid (4 columns + the hero), so the merge fires exactly when live alone
 * would not fill the screen and stops as soon as it does.
 *
 * Deliberately a count of what is ON THE PAGE, not of the bucket: both
 * numbers are the same here (the live bucket is nowhere near its 30 limit at
 * these sizes), and the page's own fill is what the threshold is about.
 */
const LIVE_MERGE_THRESHOLD = 5;

/**
 * The home feed, shared by two routes:
 *
 *   - `app/[locale]/page.tsx` — the static, CDN-cached default view, no
 *     filters. Nothing here is per-viewer: which channels you follow is a
 *     client-side answer (`FavoritesProvider`, which the cards read for the
 *     followed glow), because under `force-static` a `getSession()` would not
 *     throw — it would silently render signed-out for everyone, baked into
 *     the page every visitor shares.
 *   - `app/[locale]/feed/page.tsx` — the dynamic twin that `middleware.ts`
 *     rewrites `/?branch=…` / `/?game=…` onto, AND that a saved default-branch
 *     preference routes the bare `/` onto (see `lib/preferences/branch-pref.ts`).
 *     The same feed with the branch/game filters applied.
 *
 * The three buckets are presented as one category rail rather than three
 * stacked sections — see `<FeedCategories>` for why the switch is client-side.
 * The JP/EN branch control that used to head this page is gone; it is a saved
 * preference in /settings now, applied at the edge.
 */
export async function HomeFeed({
  locale,
  branch,
  game,
}: {
  locale: Locale;
  branch: 'JP' | 'EN' | null;
  game: string | null;
}) {
  const t = tFor(locale);
  const filterOpts: FilterOpts = {
    branchFilter: branch ?? undefined,
    gameFilter: game ?? undefined,
  };

  return (
    <ConsolePageShell
      active="home"
      crumb={[{ label: t('nav.explore') }, { label: t('home.liveCrumb') }]}
      breadcrumbAriaLabel={t('breadcrumb.aria')}
    >
      {/* Accessible h1 — the visible chrome only shows the brand mark in
          the header, so screen readers had no document title to anchor on. */}
      <h1 className="sr-only">{t('home.h1')}</h1>

      <Suspense fallback={null}>
        <FreshnessBanner locale={locale} />
      </Suspense>

      <HomeIntroStrip />

      {/* "Watch together" banner for events with several members live.
          Above the category rail, not inside the Live panel: it summarises
          what is happening across channels right now, so it should not
          disappear when you switch to Upcoming. */}
      <Suspense fallback={null}>
        <OngoingEventRail locale={locale} />
      </Suspense>

      <Suspense fallback={<FeedSkeleton />}>
        <FeedBody filterOpts={filterOpts} branch={branch} game={game} locale={locale} />
      </Suspense>
    </ConsolePageShell>
  );
}

async function FreshnessBanner({ locale }: { locale: Locale }) {
  const freshness = await withOptionalDataDeadline('home-freshness', null, getPollFreshness);
  if (!freshness) return null;
  const isStale = freshness.overdueCount > 0;
  if (!isStale || freshness.ageMs == null) return null;
  return <StaleBanner ageMs={freshness.ageMs} locale={locale} />;
}

/**
 * All three buckets under one Suspense boundary.
 *
 * They used to stream independently, one boundary each. That bought nothing
 * once the rail existed: the tab counts need all three bucket sizes before
 * the rail can paint at all, and the old page already read all three anyway
 * (the empty state needed every count to decide whether the page had anything
 * on it). One boundary also lets the collaborator briefs — which used to be
 * three separate lookups, one per section — collapse into a single query over
 * every visible stream.
 */
async function FeedBody({
  filterOpts,
  branch,
  game,
  locale,
}: {
  filterOpts: FilterOpts;
  branch: 'JP' | 'EN' | null;
  game: string | null;
  locale: Locale;
}) {
  // One cached database snapshot owns every bucket and the five-minute
  // starting-soon boundary. Its timestamp travels with the data, so a stale
  // CDN/RSC response cannot replace a newer feed already shown in this tab.
  const { live, upcoming, recent, snapshotAtMs } = await withHomeReadDeadline(() =>
    listHomeFeedSnapshot(filterOpts),
  );
  const snapshotKey = JSON.stringify([locale, branch, game]);

  if (live.length === 0 && upcoming.length === 0 && recent.length === 0) {
    return (
      <HomeFeedSnapshot key={snapshotKey} snapshotAtMs={snapshotAtMs}>
        <EmptyFeedState
          locale={locale}
          isFiltered={branch !== null || game !== null}
          // With a saved branch preference, a bare `/` would rewrite straight
          // back onto this same filtered view; the browser checks for one.
          clearsBranch={branch !== null}
        />
      </HomeFeedSnapshot>
    );
  }

  // One lookup for every stream on the page. `getStreamCollaboratorBriefs`
  // caches on the sorted-unique id set, so asking once for all three buckets
  // is both fewer queries and a better cache key than three partial asks.
  const rows = [...live, ...upcoming, ...recent];
  const briefs = await withOptionalDataDeadline<Awaited<ReturnType<typeof getStreamCollaboratorBriefs>>>('home-collaborators', new Map(), () =>
    getStreamCollaboratorBriefs(rows.map((r) => r.id)),
  );
  const attach = (bucket: StreamCardRow[]): ConsoleStreamRow[] =>
    bucket.map((s) => {
      const list = briefs.get(s.id) ?? [];
      return { ...serializeStream(s), collabCount: list.length, collabBriefs: list };
    });

  const liveRows = attach(live);
  const upcomingRows = attach(upcoming);
  const recentRows = attach(recent);

  const counts: Record<FeedCategoryId, number> = {
    live: liveRows.length,
    upcoming: upcomingRows.length,
    recent: recentRows.length,
  };
  // A bucket that came back full almost certainly has more behind it — the
  // query stopped at the limit, it did not run out of streams.
  const atLimit: Record<FeedCategoryId, boolean> = {
    live: liveRows.length >= HOME_LIMITS.live,
    upcoming: upcomingRows.length >= HOME_LIMITS.upcoming,
    recent: recentRows.length >= HOME_LIMITS.recent,
  };
  // On a thin evening the two forward-looking buckets become one panel, so
  // "what's on now" and "what's on next" are the same screen instead of two
  // tabs. Needs upcoming rows to have anything to merge IN — with the
  // schedule empty this would only rename the Live tab.
  const merged = liveRows.length < LIVE_MERGE_THRESHOLD && upcomingRows.length > 0;

  // Open on the first bucket that has anything in it, so a morning with
  // nothing live doesn't land the visitor on an empty panel. Merged, the live
  // tab holds the schedule too, so it is never the empty one.
  const initial: FeedCategoryId = merged
    ? 'live'
    : counts.live > 0
      ? 'live'
      : counts.upcoming > 0
        ? 'upcoming'
        : 'recent';

  // The hero is the lead live stream; on phones it is hidden by CSS and the
  // same stream rejoins the grid as `mobileLeadRow`. It is the first on-air
  // stream that is not members-only (most visitors cannot play those), else
  // the first on-air stream. Starting-soon rows, which the live bucket holds
  // after every on-air row, lead only when nothing is on air, again
  // preferring a non-members one. Rows the hero skips stay in the grid in
  // their usual order, tagged.
  const onAirRows = liveRows.filter((r) => r.status === 'live');
  const heroPool = onAirRows.length > 0 ? onAirRows : liveRows;
  const heroStream = heroPool.find((r) => r.isMembersOnly !== true) ?? heroPool[0] ?? null;
  const restLive = heroStream ? liveRows.filter((r) => r !== heroStream) : liveRows;
  const renderedAtMs = Date.now();

  // The × on the game chip clears the game filter only. An explicit ?branch=
  // is a separate filter and has to survive it — otherwise a shared
  // /?branch=jp&game=X link silently loses its branch on the clear. (The
  // saved-branch cookie masks this for most visitors, but not for a link.)
  const clearGameHref = buildFeedHref('/', { branch, game: null });

  const livePanel = (
    <>
      {heroStream && <ConsoleHero stream={heroStream} />}
      <ConsoleGrid
        variant="live"
        rows={restLive}
        mobileLeadRow={heroStream}
        renderedAtMs={renderedAtMs}
        markFollowed
      />
    </>
  );
  const upcomingPanel = (
    <ConsoleGrid variant="upcoming" rows={upcomingRows} renderedAtMs={renderedAtMs} />
  );

  return (
    <HomeFeedSnapshot key={snapshotKey} snapshotAtMs={snapshotAtMs}>
      <FeedCategories
        counts={counts}
        atLimit={atLimit}
        initial={initial}
        merged={merged}
        activeGame={game}
        clearHref={clearGameHref}
        // The branch is usually the saved /settings preference rather than
        // anything in the URL, so it gets a chip too. With a saved preference
        // its × has to say `branch=all`, or middleware re-applies it; without
        // one, the static `/` clears it and stays a CDN hit. The chip reads
        // the preference in the browser; this render stays session-free.
        activeBranch={branch}
        // "See all" lands on the unified /streams page; Recent opens the Past
        // tab on its 3-day window. `buildFeedHref` keeps `range=3d` and adds
        // the branch/game the viewer already has applied.
        links={{
          live: buildFeedHref('/streams/live', { branch, game }),
          upcoming: buildFeedHref('/streams/upcoming', { branch, game }),
          recent: buildFeedHref('/streams?range=3d', { branch, game }),
        }}
        panels={{
          // Merged, the two halves need their own headings: the cards alone
          // distinguish live from scheduled (badge, ticker, start time), but
          // nothing tells the reader where one bucket ends. The live half is
          // skipped outright when nothing is on air — an empty <ConsoleGrid>
          // renders "no matches", which is a strange thing to say directly
          // above a full schedule.
          live: merged ? (
            <>
              {liveRows.length > 0 && (
                <>
                  <FeedSubhead
                    label={translate(locale, 'home.liveNow')}
                    count={counts.live}
                    atLimit={atLimit.live}
                  />
                  {livePanel}
                </>
              )}
              <FeedSubhead
                label={translate(locale, 'home.upcoming')}
                count={counts.upcoming}
                atLimit={atLimit.upcoming}
              />
              {upcomingPanel}
            </>
          ) : (
            livePanel
          ),
          // Never rendered while `merged` — the rail drops the tab — but built
          // either way so the two branches stay one expression.
          upcoming: upcomingPanel,
          recent: <ConsoleGrid variant="recent" rows={recentRows} renderedAtMs={renderedAtMs} />,
        }}
      />
    </HomeFeedSnapshot>
  );
}

/**
 * Heading between the two halves of the merged Live+Upcoming panel. Reuses
 * the `.ts-section-head` treatment the channel page's sections use, so the
 * home feed does not grow a second heading vocabulary; `--tight` only trims
 * the top margin, since the rail (or the grid above) already spaces it.
 *
 * No `.ts-livedot` beside the live heading on purpose. One is already pulsing
 * on the tab a few pixels above, and the whole rail is tuned around keeping
 * that the only looping thing in the viewport.
 */
function FeedSubhead({
  label,
  count,
  atLimit,
}: {
  label: string;
  count: number;
  atLimit: boolean;
}) {
  return (
    <div className="ts-section-head ts-section-head--tight">
      <h2 className="ts-section-head__title">
        {label}
        <small>
          {count}
          {atLimit && '+'}
        </small>
      </h2>
    </div>
  );
}

/**
 * Page-level "nothing here" state, for when all three buckets are empty.
 *
 * The common way in is a <GameChip> click on a card: it pushes
 * `/?game=<label>`, and a game whose streams all ended more than 24h ago
 * empties every bucket. Without this the page rendered a breadcrumb, an empty
 * rail and nothing else — no results, no explanation, and no visible trace of
 * the filter that caused it.
 */
function EmptyFeedState({
  locale,
  isFiltered,
  clearsBranch,
}: {
  locale: Locale;
  isFiltered: boolean;
  clearsBranch: boolean;
}) {
  return (
    <div className="ts-empty" role="region" aria-label={translate(locale, 'search.noStreams')}>
      <div className="ts-empty__icon" aria-hidden>
        <svg viewBox="0 0 48 48" fill="none" className="ts-empty__svg">
          <circle cx="24" cy="24" r="20" stroke="currentColor" strokeWidth="1.5" strokeDasharray="3 3" opacity="0.3" />
          <circle cx="24" cy="24" r="12" stroke="currentColor" strokeWidth="1.5" opacity="0.5" />
          <circle cx="24" cy="24" r="4" fill="currentColor" />
          <path d="M12 24h4M32 24h4M24 12v4M24 32v4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </div>
      <p className="ts-empty__title">{translate(locale, 'search.noStreams')}</p>
      {isFiltered ? (
        <>
          <p className="ts-empty__body">{translate(locale, 'home.emptyFiltered')}</p>
          <div className="ts-empty__actions">
            {clearsBranch ? (
              <ClearBranchLink game={null} className="ts-btn ts-btn--primary">
                {translate(locale, 'filter.clearAll')}
              </ClearBranchLink>
            ) : (
              <Link href="/" className="ts-btn ts-btn--primary">
                {translate(locale, 'filter.clearAll')}
              </Link>
            )}
            <Link href="/streams/upcoming" className="ts-btn ts-btn--ghost">
              {translate(locale, 'home.emptyExploreUpcoming')}
            </Link>
          </div>
        </>
      ) : (
        <div className="ts-empty__actions">
          <Link href="/streams/upcoming" className="ts-btn ts-btn--primary">
            {translate(locale, 'home.emptyExploreUpcoming')}
          </Link>
          <Link href="/music" className="ts-btn ts-btn--ghost">
            {translate(locale, 'home.emptyExploreMusic')}
          </Link>
        </div>
      )}
    </div>
  );
}

function FeedSkeleton() {
  return (
    <div className="ts-feed-skeleton" aria-busy="true">
      <div className="ts-feed-skeleton__rail" />
      <div className="ts-feed-skeleton__head" />
      <div className="ts-feed-skeleton__rows">
        {Array.from({ length: 4 }, (_, i) => (
          <div key={i} className="ts-feed-skeleton__row" />
        ))}
      </div>
    </div>
  );
}

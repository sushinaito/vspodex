'use client';

import Link from 'next/link';
import { useCallback, useId, useRef, useState, type ReactNode } from 'react';
import { Icon } from '@/components/console/icon';
import { HoverableLink } from '@/components/hoverable-link';
import { useClearBranchHref } from '@/components/clear-branch-link';
import { useI18n } from '@/components/i18n-provider';
import type { TranslationKey } from '@/lib/i18n';

export type FeedCategoryId = 'live' | 'upcoming' | 'recent';

const CATEGORY_ORDER: readonly FeedCategoryId[] = ['live', 'upcoming', 'recent'];

/**
 * The rail in merged mode — see {@link Props.merged}. Upcoming loses its own
 * tab because its panel has been folded into the live one; it does NOT lose
 * its rows.
 */
const MERGED_ORDER: readonly FeedCategoryId[] = ['live', 'recent'];

const TITLE_KEY: Record<FeedCategoryId, TranslationKey> = {
  live: 'home.liveNow',
  upcoming: 'home.upcoming',
  recent: 'home.recentEnded',
};

/** Phone-width labels — "Recently ended" does not fit a third of a 390px rail. */
const SHORT_TITLE_KEY: Record<FeedCategoryId, TranslationKey> = {
  live: 'home.liveNowShort',
  upcoming: 'home.upcomingShort',
  recent: 'home.recentEndedShort',
};

const LINK_KEY: Record<FeedCategoryId, TranslationKey> = {
  live: 'home.seeAllLive',
  upcoming: 'home.seeAllUpcoming',
  recent: 'home.archive',
};

interface Props {
  /** Bucket sizes, for the count beside each tab name. */
  counts: Record<FeedCategoryId, number>;
  /**
   * Whether the bucket came back at its query limit. The count is the size of
   * THIS PAGE, not of the bucket, so a full one renders `20+` — a flat `20`
   * beside a longer upcoming feed would just be wrong.
   */
  atLimit: Record<FeedCategoryId, boolean>;
  /** Which tab opens selected — the server picks the first non-empty one. */
  initial: FeedCategoryId;
  /** "See all" destination per category, with any active filters preserved. */
  links: Record<FeedCategoryId, string>;
  /** Server-rendered body for each category. */
  panels: Record<FeedCategoryId, ReactNode>;
  /** Active `?game=` filter, if any — shown as a removable chip on the rail. */
  activeGame: string | null;
  /** Where the game chip's × goes. */
  clearHref: string;
  /**
   * Active branch filter, if any — from an explicit `?branch=` or, more
   * often, the saved /settings preference that middleware applies to a bare
   * `/`. Shown as a chip so a feed with half the members missing explains
   * itself; without it the preference filtered silently.
   */
  activeBranch?: 'JP' | 'EN' | null;
  /**
   * Fold Upcoming into the Live tab: one "Live & upcoming" tab holding both
   * buckets, and no separate Upcoming tab. The server turns this on when the
   * live bucket is too thin to fill a screen on its own — see
   * `LIVE_MERGE_THRESHOLD` in `app/[locale]/_home-feed.tsx`.
   *
   * `counts` / `atLimit` / `links` stay per-bucket either way; this component
   * combines them for the merged tab. The live dot in particular has to keep
   * reading the true `counts.live`, or a morning with nothing on air but a
   * full schedule would pulse a live indicator at a panel of scheduled cards.
   */
  merged?: boolean;
}

/**
 * The home feed's category rail: Live now / Upcoming / Recently ended as one
 * control, replacing both the branch filter that used to occupy this strip
 * and the three stacked `<SectionHead>`s below it. The tab absorbs the
 * heading, so the page loses a whole heading row per bucket.
 *
 * Switching is CLIENT-SIDE and mounts nothing new: all three panels are
 * server-rendered into the payload and the inactive ones carry `hidden`. That
 * is deliberate —
 *
 *   - the page already fetched all three buckets (it has to, for the counts,
 *     and the old empty-state read them all too), so nothing extra is queried;
 *   - a `?tab=` param would push the highest-traffic route onto the dynamic
 *     twin for every tab click, which is exactly the CDN cost the branch
 *     preference was moved out of the page to avoid;
 *   - `hidden` rather than unmounting keeps scroll position and avoids
 *     re-running the cards' hydration on every switch.
 *
 * An empty bucket keeps its tab, dimmed and `disabled`. The sections used to
 * return `null` when empty, so a quiet morning silently dropped whole
 * sections from the page and there was no way to tell "nothing is live" from
 * "the feature moved".
 *
 * The one exception is `merged` (see {@link Props.merged}): on a thin
 * evening Upcoming stops being a tab and becomes the second half of the Live
 * panel, so the visitor sees what is on now AND what is coming without
 * having to find the tab. That is a fold, not a drop — every row still
 * renders.
 */
export function FeedCategories({
  counts,
  atLimit,
  initial,
  links,
  panels,
  activeGame,
  clearHref,
  activeBranch = null,
  merged = false,
}: Props) {
  const { t } = useI18n();
  const clearBranchHref = useClearBranchHref(activeGame);
  // Keep the visitor's choice across refreshes. Its visible equivalent is
  // derived below because Upcoming can merge into Live, or a bucket can empty.
  const [preferred, setPreferred] = useState<FeedCategoryId>(initial);
  const baseId = useId();
  const tabRefs = useRef<Partial<Record<FeedCategoryId, HTMLButtonElement | null>>>({});

  const order = merged ? MERGED_ORDER : CATEGORY_ORDER;
  // In merged mode the live tab speaks for two buckets: its count is the sum,
  // and it is "full" if either half stopped at its query limit.
  const isMergedLive = (id: FeedCategoryId) => merged && id === 'live';
  const countOf = (id: FeedCategoryId) =>
    isMergedLive(id) ? counts.live + counts.upcoming : counts[id];
  const atLimitOf = (id: FeedCategoryId) =>
    isMergedLive(id) ? atLimit.live || atLimit.upcoming : atLimit[id];
  // The trailing "see all" follows the panel, so a merged live tab borrows
  // Upcoming's: everything live is already on the page when it is merged, and
  // the schedule is the half that continues past the fold.
  const linkOf = (id: FeedCategoryId) => (isMergedLive(id) ? links.upcoming : links[id]);
  const linkKeyOf = (id: FeedCategoryId) => (isMergedLive(id) ? LINK_KEY.upcoming : LINK_KEY[id]);
  const titleKeyOf = (id: FeedCategoryId): TranslationKey =>
    isMergedLive(id) ? 'home.liveAndUpcoming' : TITLE_KEY[id];
  const shortTitleKeyOf = (id: FeedCategoryId): TranslationKey =>
    isMergedLive(id) ? 'home.liveAndUpcomingShort' : SHORT_TITLE_KEY[id];

  const selectable = order.filter((id) => countOf(id) > 0);
  const preferredVisible = merged && preferred === 'upcoming' ? 'live' : preferred;
  const initialVisible = merged && initial === 'upcoming' ? 'live' : initial;
  const active = selectable.includes(preferredVisible)
    ? preferredVisible
    : selectable.includes(initialVisible)
      ? initialVisible
      : (selectable[0] ?? initialVisible);
  // A Live tab that is not at its query limit already shows every live
  // stream, so "See all live" would only repeat the panel. Upcoming and
  // Recently ended continue past the fold; a merged Live tab links Upcoming.
  const showSeeAll = !(active === 'live' && !merged && !atLimit.live);

  // Arrow-key movement between tabs, per the ARIA tabs pattern: `role="tab"`
  // sets the expectation that the group is one tab stop and the arrows move
  // within it. Empty tabs are skipped rather than trapped on.
  const onKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
      if (!keys.includes(event.key) || selectable.length === 0) return;
      event.preventDefault();
      const at = selectable.indexOf(active);
      let next: FeedCategoryId;
      if (event.key === 'Home') next = selectable[0]!;
      else if (event.key === 'End') next = selectable[selectable.length - 1]!;
      else {
        const step = event.key === 'ArrowRight' ? 1 : -1;
        const from = at === -1 ? 0 : at;
        next = selectable[(from + step + selectable.length) % selectable.length]!;
      }
      setPreferred(next);
      tabRefs.current[next]?.focus();
    },
    [active, selectable],
  );

  return (
    <>
      <div className="ts-catrail">
        <div
          className="ts-catrail__tabs"
          role="tablist"
          aria-label={t('home.categoryAria')}
          onKeyDown={onKeyDown}
        >
          {order.map((id) => {
            const count = countOf(id);
            const isEmpty = count === 0;
            const isOn = active === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                id={`${baseId}-tab-${id}`}
                aria-controls={`${baseId}-panel-${id}`}
                aria-selected={isOn}
                // Only the selected tab is in the tab order; the arrows reach
                // the others. Without this the rail is three tab stops.
                tabIndex={isOn ? 0 : -1}
                disabled={isEmpty}
                ref={(el) => {
                  tabRefs.current[id] = el;
                }}
                className={`ts-cat${isOn ? ' is-on' : ''}${isEmpty ? ' is-empty' : ''}`}
                onClick={() => setPreferred(id)}
              >
                {id === 'live' && counts.live > 0 && <span className="ts-livedot" aria-hidden />}
                <span className="ts-cat__label">{t(titleKeyOf(id))}</span>
                <span className="ts-cat__label ts-cat__label--short">
                  {t(shortTitleKeyOf(id))}
                </span>
                <small className="ts-cat__count">
                  {count}
                  {atLimitOf(id) && '+'}
                </small>
              </button>
            );
          })}
        </div>

        <div className="ts-catrail__end">
          {activeBranch && (
            <span className="ts-catrail__game">
              <span className="ts-catrail__game-label">
                {t(activeBranch === 'JP' ? 'filter.branchJp' : 'filter.branchEn')}
              </span>
              <HoverableLink
                href={clearBranchHref}
                prefetch={false}
                className="ts-catrail__game-clear"
                aria-label={t('home.clearBranch')}
                title={t('home.clearBranch')}
              >
                <Icon name="x" size={12} />
              </HoverableLink>
            </span>
          )}
          {activeGame && (
            <span className="ts-catrail__game">
              <span className="ts-catrail__game-label">{activeGame}</span>
              <HoverableLink
                href={clearHref}
                prefetch={false}
                className="ts-catrail__game-clear"
                aria-label={t('filter.clearAll')}
              >
                <Icon name="x" size={12} />
              </HoverableLink>
            </span>
          )}
          {showSeeAll ? (
            <Link href={linkOf(active)} className="ts-catrail__link" prefetch={false}>
              {t(linkKeyOf(active))} <Icon name="chevR" size={12} />
            </Link>
          ) : null}
        </div>
      </div>

      {order.map((id) => (
        <div
          key={id}
          id={`${baseId}-panel-${id}`}
          role="tabpanel"
          aria-labelledby={`${baseId}-tab-${id}`}
          hidden={active !== id}
        >
          {panels[id]}
        </div>
      ))}
    </>
  );
}

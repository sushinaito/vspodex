'use client';

import { useRouter } from 'next/navigation';
import { useTransition, type MouseEvent } from 'react';
import { HoverableLink } from '@/components/hoverable-link';
import { useI18n } from '@/components/i18n-provider';
import { GAME_FILTERS, buildFeedHref } from '@/lib/streams/game-filters';

interface Props {
  /** Page-relative path the filters live on (e.g. '/' or '/streams/live'). */
  basePath: string;
  /** Currently active branch. `null` = all members. */
  activeBranch: 'JP' | 'EN' | null;
  /** Currently active game slug. `null` = all games. */
  activeGame: string | null;
  /** Render the horizontally-scrolling game chip row. Default `true`. */
  showGameChips?: boolean;
}

/**
 * Top-of-feed filter bar — text-only, Holodex-style. A segmented control
 * for the branch (All / JP / EN) and a horizontally-scrolling pill row for
 * the game. Active option is a flat camellia fill across both control
 * types so the strip stays visually quiet.
 *
 * Renders real <Link>s for shareability / right-click open, but intercepts
 * left-click navigation so we can wrap it in `useTransition`. Without the
 * transition the dynamic feed pages feel frozen for the ~300–500ms
 * the server takes to re-query Postgres + re-render — the click registers but
 * nothing visibly changes. With it, the browser can paint a `data-pending`
 * dim immediately and React keeps the previous tree interactive while the
 * next one streams in.
 */
export function FeedFilters({ basePath, activeBranch, activeGame, showGameChips = true }: Props) {
  const { t } = useI18n();
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  // "Clear" has to appear whenever *any* filter is set, including a game the
  // chip row isn't rendering. Surfaces with `showGameChips={false}` (home,
  // feeds) are still reachable with `?game=…` — a <GameChip> on a stream
  // card pushes `/?game=Stardew%20Valley` — and gating on `showGameChips`
  // meant that state had no visible indicator and no way out: the branch
  // control showed "All", the chip row was absent, and a filter matching
  // nothing left the page blank.
  const isFiltered = activeBranch !== null || activeGame !== null;

  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    // Only hijack plain left-clicks so cmd/ctrl/shift-click still works as
    // "open in new tab/window".
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const anchor = (e.target as HTMLElement).closest('a');
    if (!anchor || !anchor.href || anchor.target === '_blank') return;
    const url = new URL(anchor.href);
    if (url.origin !== window.location.origin) return;
    e.preventDefault();
    startTransition(() => router.push(url.pathname + url.search));
  };

  return (
    <div
      className="ts-filters"
      aria-label={t('filter.aria')}
      onClick={onClick}
      data-pending={pending ? '' : undefined}
    >
      <div className="ts-filters__group">
        {/* prefetch={false} + hover warmup on every filter link: these live
            on force-dynamic pages next to AutoRefresh, whose router.refresh()
            purges the client router cache each tick and re-arms viewport
            prefetch — forced `prefetch` here meant several extra SSR renders
            of the same route per tick per open tab. HoverableLink still
            warms the target on hover/focus intent, so switching stays
            snappy without the per-tick fan-out. */}
        <div className="ts-segmented" role="tablist" aria-label={t('filter.branchAria')}>
          <HoverableLink
            href={buildFeedHref(basePath, { branch: null, game: activeGame })}
            className={`ts-segmented__opt${activeBranch === null ? ' is-on' : ''}`}
            role="tab"
            aria-selected={activeBranch === null}
            prefetch={false}
          >
            {t('common.all')}
          </HoverableLink>
          <HoverableLink
            href={buildFeedHref(basePath, { branch: 'JP', game: activeGame })}
            className={`ts-segmented__opt${activeBranch === 'JP' ? ' is-on' : ''}`}
            role="tab"
            aria-selected={activeBranch === 'JP'}
            prefetch={false}
          >
            JP
          </HoverableLink>
          <HoverableLink
            href={buildFeedHref(basePath, { branch: 'EN', game: activeGame })}
            className={`ts-segmented__opt${activeBranch === 'EN' ? ' is-on' : ''}`}
            role="tab"
            aria-selected={activeBranch === 'EN'}
            prefetch={false}
          >
            EN
          </HoverableLink>
        </div>
      </div>

      {showGameChips && (
        <div className="ts-filters__group ts-filters__group--scroll">
          <div className="ts-game-chips" role="tablist" aria-label={t('filter.gameAria')}>
            <HoverableLink
              href={buildFeedHref(basePath, { branch: activeBranch, game: null })}
              className={`ts-game-chip${activeGame === null ? ' is-on' : ''}`}
              role="tab"
              aria-selected={activeGame === null}
              prefetch={false}
            >
              {t('common.all')}
            </HoverableLink>
            {GAME_FILTERS.map((g) => (
              <HoverableLink
                key={g.slug}
                href={buildFeedHref(basePath, { branch: activeBranch, game: g.slug })}
                className={`ts-game-chip${activeGame === g.slug ? ' is-on' : ''}`}
                role="tab"
                aria-selected={activeGame === g.slug}
                prefetch={false}
              >
                {g.label}
              </HoverableLink>
            ))}
          </div>
        </div>
      )}

      {isFiltered && (
        // Clears both axes unconditionally. It used to preserve `game` when
        // the chip row was hidden, on the theory that the surface doesn't own
        // that filter — but that made Clear a no-op for exactly the case it
        // now exists to rescue (game-only filter, no chip row), and it
        // contradicts the control's own `filter.clearAll` label.
        <HoverableLink
          href={buildFeedHref(basePath, { branch: null, game: null })}
          className="ts-filters__clear"
          aria-label={t('filter.clearAll')}
          prefetch={false}
        >
          <span aria-hidden>×</span>
          <span>{t('common.clear')}</span>
        </HoverableLink>
      )}
    </div>
  );
}

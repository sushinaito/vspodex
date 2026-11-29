'use client';

import Link from 'next/link';
import { useI18n } from '@/components/i18n-provider';
import { categoryHref, localizedCategoryLabel } from '@/lib/streams/categories';

interface Props {
  label: string;
  /**
   * Curated GAME_FILTERS slug (e.g. "apex"). When null, the chip still
   * navigates — the label itself is used as the filter param so LLM-extracted
   * free-form games ("Stardew Valley") and title-hashtag tags ("ぶいすぽ激ロー")
   * are clickable too. The feed query OR-matches the param against
   * topic_slug / gameCanonical / title hashtag — see buildSharedFilters.
   */
  slug: string | null;
  /**
   * `'card'`: dark tag on the thumbnail's top-left overlay, beside the
   * LIVE/SCHEDULED/ENDED status badge.
   * `'pill'`: watch-page pill row, alongside live/scheduled/platform pills.
   */
  variant?: 'card' | 'pill';
  /** Status tab to open on `/streams` — see {@link categoryHref}. */
  tab?: 'live' | 'upcoming' | null;
}

/**
 * Game chip rendered on stream cards and the watch page. A real link, so it
 * can be opened in a new tab and is announced as one.
 *
 * On a card it must NOT sit inside the card's thumbnail `<a>` — nested
 * interactive content is invalid HTML and leaves keyboard and screen-reader
 * users with two overlapping targets. The cards render it in an overlay
 * beside the thumbnail link instead (`.ts-cs-card__tags`,
 * `.ts-cs-hero__media-overlay`).
 *
 * Navigates to `/streams`, not the home feed: the home feed only shows the
 * last/next 24h, so a chip for a game nobody is streaming right now landed on
 * an empty page. `tab` keeps the viewer in the same moment — a chip on a
 * live card opens that game's live streams, not its Past archive.
 *
 * `prefetch={false}` and no hover prefetch: a feed carries dozens of chips,
 * and the browse page is per-request.
 */
export function GameChip({ label, slug, variant = 'card', tab = null }: Props) {
  const { t } = useI18n();
  const className = `ts-game-chip ts-game-chip--${variant}`;
  const filterValue = slug ?? label;
  const displayLabel = localizedCategoryLabel(filterValue, label, t);
  return (
    <Link
      href={categoryHref(filterValue, tab)}
      prefetch={false}
      className={className}
      title={t('game.browseCategory', { label: displayLabel })}
    >
      {displayLabel}
    </Link>
  );
}

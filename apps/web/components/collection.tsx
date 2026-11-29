import Link from 'next/link';
import type { ReactNode } from 'react';
import type { CollectionPagerMode } from '@/lib/streams/archive-filters';
import { pageWindow } from '@/lib/pager-window';
import { PagerJump } from './pager-jump';

/**
 * Shared chrome for every list surface — the header, the empty state and the
 * pager.
 *
 * These exist because the same three things had drifted into eight class
 * names across the app: two header systems (`.ts-section-header` and
 * `.ts-section-head`), three empty states (`.ts-empty-section`,
 * `.ts-cs-empty`, `.ts-category-dead`) and two pagers, one of which carried
 * its layout in inline styles. Surfaces should differ in which FILTERS they
 * offer — never in how a page number or an empty result looks.
 *
 * Server components on purpose: none of this needs interactivity, and keeping
 * them off the client boundary means a page can render its whole shell
 * without shipping JS for it.
 */

interface HeaderProps {
  title: ReactNode;
  /**
   * Size of the whole matching set — NOT the number of rows on this page.
   * One semantic everywhere: `/filter/recent` used to print its page length,
   * which reads as "there are only 24 of these".
   */
  count?: number;
  /**
   * True when the set moves under the viewer (the live rail). The count is
   * then a snapshot rather than a total, and says so.
   */
  live?: boolean;
  /** Locale for digit grouping. */
  locale?: string;
  /** Right-hand slot — a "see all" link, a clear button. */
  action?: ReactNode;
}

export function CollectionHeader({ title, count, live, locale, action }: HeaderProps) {
  const formatted =
    count === undefined ? null : new Intl.NumberFormat(locale ?? 'en').format(count);
  return (
    <div className="ts-coll-head">
      <h2 className="ts-coll-head__title">
        <span>{title}</span>
        {formatted !== null && (
          <span className={`ts-coll-head__count${live ? ' is-live' : ''}`}>{formatted}</span>
        )}
      </h2>
      {action && <div className="ts-coll-head__action">{action}</div>}
    </div>
  );
}

interface EmptyProps {
  /** One sentence. Say what is absent, not "no results found". */
  message: ReactNode;
  /**
   * Optional recovery slot. Filter surfaces fill it with one row per applied
   * condition and what dropping it would return; surfaces with no filters
   * (an empty follow list, an empty history) pass a link somewhere useful.
   */
  children?: ReactNode;
}

export function CollectionEmpty({ message, children }: EmptyProps) {
  return (
    <div className="ts-coll-empty">
      <p className="ts-coll-empty__msg">{message}</p>
      {children}
    </div>
  );
}

interface RescueProps {
  heading: string;
  rows: { key: string; href: string; label: string; count: string }[];
}

/**
 * "Drop one and you get results" — the recovery rows under an over-filtered
 * empty state. Ordered by what gives back the most, because that is the
 * suggestion most likely to be the one the viewer wants.
 */
export function CollectionRescue({ heading, rows }: RescueProps) {
  if (rows.length === 0) return null;
  return (
    <div className="ts-coll-rescue">
      <div className="ts-coll-rescue__head">{heading}</div>
      {rows.map((r) => (
        <Link key={r.key} href={r.href} prefetch={false} className="ts-coll-rescue__row">
          <span className="ts-coll-rescue__icon" aria-hidden>
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                 strokeWidth="1.7" strokeLinecap="round">
              <path d="M4 8h8" />
            </svg>
          </span>
          <span className="ts-coll-rescue__label">{r.label}</span>
          <span className="ts-coll-rescue__count">{r.count}</span>
        </Link>
      ))}
    </div>
  );
}

interface PagerProps {
  mode: CollectionPagerMode;
  ariaLabel: string;
  /** `pages` mode — the current page (1-based) and how many there are. */
  page?: number;
  lastPage?: number;
  /**
   * `pages` mode — the URL for page `n`. The one place the surface's URL
   * grammar lives: the numbered links, prev/next AND the client jump form all
   * derive from it (the jump form gets `pageHref(2)` minus the `page` key and
   * puts `page` back itself).
   */
  pageHref?: (n: number) => string;
  /** Legacy routes can retain their existing query key. */
  pageParam?: string;
  /** Client-only collections paginate already loaded rows without a request. */
  onPageChange?: (n: number) => void;
  /** `pages` mode — size of the whole set, for the "showing X–Y of N" line. */
  total?: number;
  pageSize?: number;
  /** Locale for digit grouping in the range line. */
  locale?: string;
  prevLabel?: string;
  nextLabel?: string;
  /** Visible label before the jump input ("Go to"). */
  jumpLabel?: string;
  /** `aria-label` of the jump input ("Jump to page"). */
  jumpAria?: string;
  /** Jump submit button text ("Go"). */
  jumpGo?: string;
  /** Accessible name of page link `n` ("Page 12"). */
  pageAria?: (n: number) => string;
  /** Screen-reader text for an ellipsis ("Skipped pages"). */
  gapLabel?: string;
  /**
   * "Showing 37–72 of 3,690". Rendered only with `total` and `pageSize`. The
   * three numbers arrive already grouped for `locale` (the pager owns the
   * formatter), so the line agrees with the header count and the tab badges
   * without every caller remembering to format.
   */
  rangeLabel?: (from: string, to: string, total: string) => string;
  /** `more` mode — a cursor URL, or null when the list is exhausted. */
  moreHref?: string | null;
  moreLabel?: string;
  /** `none` mode — an optional line stating the list is complete. */
  noneLabel?: string;
}

function Chevron({ dir }: { dir: 'left' | 'right' }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {dir === 'left' ? <path d="M10 3.5 5.5 8l4.5 4.5" /> : <path d="m6 3.5 4.5 4.5L6 12.5" />}
    </svg>
  );
}

/**
 * One visual language, three mechanisms.
 *
 * Some collections are already loaded locally; others use server URLs.
 * `pages` supports either numbered URLs or a local page-change callback;
 * `more` is available for cursor readers, and `none` is for complete lists.
 * The surface picks the mode; nobody picks the look.
 *
 * `pages` renders a numbered row — first and last always visible, two
 * siblings either side of the current page, an ellipsis where two or more
 * pages are skipped (see `pageWindow`) — plus prev/next, a jump-to-page form
 * and a "showing X–Y of N" line. Every link is `prefetch={false}`: each page
 * is a full serverless render and hovering a row of ten of them must not
 * start ten.
 */
export function CollectionPager({
  mode,
  ariaLabel,
  page,
  lastPage,
  pageHref,
  pageParam = 'page',
  onPageChange,
  total,
  pageSize,
  locale,
  prevLabel = '←',
  nextLabel = '→',
  jumpLabel,
  jumpAria,
  jumpGo,
  pageAria,
  gapLabel,
  rangeLabel,
  moreHref,
  moreLabel,
  noneLabel,
}: PagerProps) {
  if (mode === 'none') {
    return noneLabel ? <p className="ts-coll-pager__none">{noneLabel}</p> : null;
  }

  if (mode === 'more') {
    if (!moreHref) return null;
    return (
      <nav className="ts-coll-pager is-more" aria-label={ariaLabel}>
        <Link href={moreHref} prefetch={false} className="ts-btn ts-coll-pager__wide">
          {moreLabel} ↓
        </Link>
      </nav>
    );
  }

  // `pages`.
  if (page === undefined || lastPage === undefined || (!pageHref && !onPageChange)) return null;
  const last = Math.max(1, lastPage);
  const current = Math.min(last, Math.max(1, page));
  const nf = new Intl.NumberFormat(locale ?? 'en');

  let range: string | null = null;
  if (page <= last && rangeLabel && total !== undefined && pageSize !== undefined && total > 0 && pageSize > 0) {
    const from = (current - 1) * pageSize + 1;
    const to = Math.min(total, current * pageSize);
    range = rangeLabel(nf.format(from), nf.format(to), nf.format(total));
  }

  // A single page has nothing to walk — the range line alone says it all.
  if (last <= 1) {
    return range ? <p className="ts-coll-pager__range is-alone">{range}</p> : null;
  }

  // What the client jump form rebuilds URLs from: the surface's own href for
  // any page, with the page key stripped. Derived here so the client never
  // learns the surface's URL grammar.
  const probe = new URL(pageHref?.(2) ?? '/', 'http://x');
  probe.searchParams.delete(pageParam);
  const jumpParams: Record<string, string> = {};
  probe.searchParams.forEach((v, k) => {
    jumpParams[k] = v;
  });

  const ariaFor = pageAria ?? ((n: number) => String(n));
  // Two windows, one shown at a time by the stylesheet (see `.ts-coll-pager`
  // in globals.css): the narrow one keeps one sibling instead of two so a
  // phone-width row still fits without the ellipsis rule being approximated
  // in CSS.
  const pageList = (siblings: 1 | 2) => (
    <ol className={`ts-coll-pager__pages ${siblings === 2 ? 'is-wide' : 'is-narrow'}`}>
      {pageWindow(current, last, { siblings }).map((entry, i) =>
        entry === 'gap' ? (
          <li key={`gap-${i}`} className="ts-coll-pager__gap">
            <span aria-hidden>…</span>
            {gapLabel && <span className="ts-sr-only">{gapLabel}</span>}
          </li>
        ) : entry === current ? (
          <li key={entry}>
            <span className="ts-coll-pager__page is-current" aria-current="page">
              <span aria-hidden>{nf.format(entry)}</span>
              <span className="ts-sr-only">{ariaFor(entry)}</span>
            </span>
          </li>
        ) : (
          <li key={entry}>
            {onPageChange ? (
              <button type="button" className="ts-coll-pager__page" aria-label={ariaFor(entry)} onClick={() => onPageChange(entry)}>
                {nf.format(entry)}
              </button>
            ) : <Link
              href={pageHref!(entry)}
              prefetch={false}
              className="ts-coll-pager__page"
              aria-label={ariaFor(entry)}
            >
              {nf.format(entry)}
            </Link>}
          </li>
        ),
      )}
    </ol>
  );

  return (
    <nav className="ts-coll-pager is-pages" aria-label={ariaLabel}>
      <div className="ts-coll-pager__row">
        {current > 1 ? (
          onPageChange ? (
            <button type="button" className="ts-coll-pager__btn is-prev" onClick={() => onPageChange(current - 1)}>
              <Chevron dir="left" /><span>{prevLabel}</span>
            </button>
          ) : <Link
            href={pageHref!(current - 1)}
            prefetch={false}
            rel="prev"
            className="ts-coll-pager__btn is-prev"
          >
            <Chevron dir="left" />
            <span>{prevLabel}</span>
          </Link>
        ) : (
          <span className="ts-coll-pager__btn is-prev is-disabled" aria-disabled="true">
            <Chevron dir="left" />
            <span>{prevLabel}</span>
          </span>
        )}

        {pageList(2)}
        {pageList(1)}

        {jumpLabel && jumpAria && jumpGo && (
          <PagerJump
            key={`${probe.pathname}${probe.search}:${current}:${last}`}
            pathname={probe.pathname}
            params={jumpParams}
            pageParam={pageParam}
            onPageChange={onPageChange}
            page={current}
            lastPage={last}
            label={jumpLabel}
            aria={jumpAria}
            go={jumpGo}
          />
        )}

        {current < last ? (
          onPageChange ? (
            <button type="button" className="ts-coll-pager__btn is-next" onClick={() => onPageChange(current + 1)}>
              <span>{nextLabel}</span><Chevron dir="right" />
            </button>
          ) : <Link
            href={pageHref!(current + 1)}
            prefetch={false}
            rel="next"
            className="ts-coll-pager__btn is-next"
          >
            <span>{nextLabel}</span>
            <Chevron dir="right" />
          </Link>
        ) : (
          <span className="ts-coll-pager__btn is-next is-disabled" aria-disabled="true">
            <span>{nextLabel}</span>
            <Chevron dir="right" />
          </span>
        )}
      </div>
      {range && <p className="ts-coll-pager__range">{range}</p>}
    </nav>
  );
}

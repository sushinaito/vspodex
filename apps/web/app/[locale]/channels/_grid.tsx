'use client';

import { memo, useMemo, useState } from 'react';
import { Icon } from '@/components/console/icon';
import { accentFor } from '@/components/console/palette';
import { HoverableLink } from '@/components/hoverable-link';
import { useI18n } from '@/components/i18n-provider';
import { avatarAt } from '@/lib/img';
import { useUrlHashState } from '@/lib/use-url-hash-state';
import type { TranslationKey } from '@/lib/i18n';
import { FilterSelect, type SelectOption } from '@/components/filter-select';

interface SerializedChannelRow {
  id: string;
  slug: string;
  displayName: string;
  avatarUrl: string | null;
  accentColor: string | null;
  country: string | null;
  /** ISO `YYYY-MM-DD`, or null. Never displayed — it is the default ordering. */
  debutDate: string | null;
  isLive: boolean;
}

type StatusFilter = 'all' | 'live';
type SortKey = 'debut' | 'name';

interface Props {
  rows: SerializedChannelRow[];
}

/**
 * Channel directory — a portrait wall grouped by branch.
 *
 * This page answers "who is on the roster", not "who is streaming right
 * now"; the home feed already answers the latter, and the card grid this
 * replaced spent 184px per channel restating it. Portraits are the primary
 * content: a channel's own `accent_color` is the portrait ring, so colour
 * reads as identity, and camellia is reserved for live.
 *
 * Deliberately absent, versus the card grid:
 *   - Last-stream and scheduled counts. Both belong to the stream feeds and
 *     channel page; carrying them here cost two nested boxes per card and
 *     printed "No upcoming" on a third of the directory.
 *   - The platform filter. Every channel's `primary_platform` is `youtube`,
 *     so "Twitch" matched 0 rows and "YouTube" matched all of them.
 *   - Generation labels. Debut date carries the same ordering without
 *     printing a scheme label under all 33 portraits, and it degrades
 *     gracefully for channels that belong to no generation at all.
 *   - A relative-time clock. Without one there is no render-time `Date.now()`
 *     in this tree, so the prerendered HTML can't disagree with hydration.
 */
export function ChannelDirectoryGrid({ rows }: Props) {
  const { t, locale } = useI18n();
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [sort, setSort] = useState<SortKey>('debut');
  useUrlHashState(
    { q: search, status: statusFilter === 'all' ? null : statusFilter, sort: sort === 'debut' ? null : sort },
    (params) => {
      setSearch(params.get('q') ?? '');
      if (params.get('status') === 'live') setStatusFilter('live');
      if (params.get('sort') === 'name') setSort('name');
    },
  );

  const collator = useMemo(() => new Intl.Collator(locale), [locale]);

  const sortOptions = useMemo<SelectOption[]>(
    () => [
      { value: 'debut', label: t('channels.sortDebut') },
      { value: 'name', label: t('channels.sortName') },
    ],
    [t],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (statusFilter === 'live' && !r.isLive) return false;
      if (q && !r.displayName.toLowerCase().includes(q) && !r.slug.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [rows, search, statusFilter]);

  const bands = useMemo(
    () => groupIntoBands(filtered, sort, collator),
    [filtered, sort, collator],
  );

  const isFiltered = statusFilter !== 'all' || search.trim() !== '';
  const liveCount = useMemo(() => rows.filter((r) => r.isLive).length, [rows]);

  const clearAll = () => {
    setSearch('');
    setStatusFilter('all');
  };

  return (
    <div className="ts-cw">
      <div className="ts-cw-toolbar">
        <div className="ts-cw-chips" role="group" aria-label={t('channels.status')}>
          <StatusChip
            label={t('common.all')}
            count={rows.length}
            on={statusFilter === 'all'}
            onClick={() => setStatusFilter('all')}
          />
          <StatusChip
            label={t('nav.liveShort')}
            count={liveCount}
            on={statusFilter === 'live'}
            onClear={statusFilter === 'live' ? () => setStatusFilter('all') : undefined}
            onClick={() => setStatusFilter('live')}
          />
        </div>

        {isFiltered && (
          <span className="ts-cw-toolbar__count" aria-live="polite">
            {t('channels.summary', { filtered: filtered.length, total: rows.length })}
          </span>
        )}

        <span className="ts-cw-toolbar__spacer" />

        <FilterSelect
          label={t('channels.sort')}
          ariaLabel={t('channels.sortAria')}
          value={sort}
          defaultValue="debut"
          options={sortOptions}
          onSelect={(v) => setSort(v as SortKey)}
        />

        {/* Deliberately NOT `.ts-search-input-wrap`: that class belongs to the
            header search, which collapses to an icon button under 640px
            (`display: none` on the wrap). Borrowing it hid this field on every
            phone. Only `.ts-search-input` is shared — the input chrome itself
            carries no media query. */}
        <div className="ts-cw-search">
          <span className="ts-cw-search__icon" aria-hidden>
            <Icon name="search" size={15} stroke={2} />
          </span>
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('channels.searchPlaceholder')}
            className="ts-search-input"
            aria-label={t('channels.searchAria')}
          />
        </div>
      </div>

      {bands.length === 0 ? (
        <div className="ts-cs-empty">
          <Icon name="search" size={26} stroke={1.4} />
          <span>
            {search.trim()
              ? t('channels.noResultsFor', { query: search.trim() })
              : t('channels.noResults')}
          </span>
          <small className="ts-cw-empty__hint">{t('channels.searchScope')}</small>
          <button type="button" className="ts-cw-clear" onClick={clearAll}>
            <Icon name="x" size={12} />
            {t('channels.clearFilters')}
          </button>
        </div>
      ) : (
        bands.map((band) => (
          <section key={band.key} className="ts-cw-band">
            <h2 className="ts-cw-band__head">
              <span className="ts-cw-band__label">{t(band.labelKey)}</span>
              <span className="ts-cw-band__count">{band.rows.length}</span>
              <span className="ts-cw-band__rule" aria-hidden />
            </h2>
            <ul className="ts-cw-grid">
              {band.rows.map((row) => (
                <ChannelTile key={row.id} row={row} liveLabel={t('nav.liveShort')} />
              ))}
            </ul>
          </section>
        ))
      )}
    </div>
  );
}

function StatusChip({
  label,
  count,
  on,
  onClick,
  onClear,
}: {
  label: string;
  count: number;
  on: boolean;
  onClick: () => void;
  onClear?: () => void;
}) {
  return (
    <button
      type="button"
      className={`ts-cw-chip${on ? ' is-on' : ''}`}
      aria-pressed={on}
      onClick={on && onClear ? onClear : onClick}
    >
      {label}
      <span className="ts-cw-chip__count">{count}</span>
      {on && onClear && <Icon name="x" size={11} />}
    </button>
  );
}

/**
 * Memoized so typing in the search field doesn't re-run `avatarAt` and
 * `accentFor` for every channel on every keystroke. Row identities are stable
 * — the same objects are filtered and regrouped, never rebuilt — so the
 * default shallow compare holds.
 */
const ChannelTile = memo(function ChannelTile({
  row,
  liveLabel,
}: {
  row: SerializedChannelRow;
  liveLabel: string;
}) {
  const avatar = avatarAt(row.avatarUrl, 160);
  return (
    <li className="ts-cw-tile">
      <HoverableLink
        href={`/channel/${row.slug}`}
        prefetch={false}
        className="ts-cw-tile__link"
        style={{ ['--row-accent' as string]: accentFor(row) }}
      >
        <span className={`ts-cw-tile__portrait${row.isLive ? ' is-live' : ''}`}>
          {avatar ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={avatar}
              alt=""
              className="ts-cw-tile__img"
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
            />
          ) : (
            <span className="ts-cw-tile__fallback" aria-hidden>
              {row.displayName.slice(0, 1)}
            </span>
          )}
          {row.isLive && <span className="ts-cw-tile__live">{liveLabel}</span>}
        </span>
        <span className="ts-cw-tile__name">{row.displayName}</span>
      </HoverableLink>
    </li>
  );
});

interface Band {
  key: string;
  labelKey: TranslationKey;
  rows: SerializedChannelRow[];
}

/**
 * Group into branch bands, ordered JP → EN → any other code → unbranched.
 *
 * Only `JP` and `EN` get a translated label; an unrecognised code would need
 * a key that doesn't exist, so those fall in with the unbranched band rather
 * than rendering a raw column value as a heading.
 */
const BRANCH_LABELS: Record<string, TranslationKey> = {
  JP: 'channels.branchJp',
  EN: 'channels.branchEn',
};
const BRANCH_ORDER = ['JP', 'EN'];

function groupIntoBands(
  rows: SerializedChannelRow[],
  sort: SortKey,
  collator: Intl.Collator,
): Band[] {
  const buckets = new Map<string, SerializedChannelRow[]>();
  for (const row of rows) {
    const key = row.country && BRANCH_LABELS[row.country] ? row.country : '';
    const bucket = buckets.get(key);
    if (bucket) bucket.push(row);
    else buckets.set(key, [row]);
  }

  const compare = (a: SerializedChannelRow, b: SerializedChannelRow) => {
    if (sort === 'debut') {
      const delta = compareDebut(a.debutDate, b.debutDate);
      if (delta !== 0) return delta;
    }
    return collator.compare(a.displayName, b.displayName);
  };

  return [...buckets.entries()]
    .sort(([a], [b]) => branchRank(a) - branchRank(b))
    .map(([key, bandRows]) => ({
      key: key || 'other',
      labelKey: BRANCH_LABELS[key] ?? 'channels.branchOther',
      rows: [...bandRows].sort(compare),
    }));
}

function branchRank(code: string): number {
  const index = BRANCH_ORDER.indexOf(code);
  // The unbranched band ('') sorts last, after every recognised branch.
  return index === -1 ? BRANCH_ORDER.length : index;
}

/**
 * Earliest debut first, undated channels last.
 *
 * `debut_date` is an ISO `YYYY-MM-DD` string, so a plain string compare is
 * already chronological — no Date parsing, and nothing here can drift with the
 * viewer's timezone. Ordering by debut reproduces the generation ordering it
 * replaced (1期 debuted before 2期, and so on) without printing a scheme label
 * under every portrait, and it still places channels that belong to no
 * generation at all.
 */
function compareDebut(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  return a < b ? -1 : 1;
}

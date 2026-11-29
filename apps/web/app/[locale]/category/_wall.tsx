'use client';

import { memo, useMemo, useRef, useState } from 'react';
import { CollectionPager } from '@/components/collection';
import { Icon } from '@/components/console/icon';
import { accentFor } from '@/components/console/palette';
import { FilterSelect, type SelectOption } from '@/components/filter-select';
import { HoverableLink } from '@/components/hoverable-link';
import { useI18n } from '@/components/i18n-provider';
import { LocalTime } from '@/components/local-time';
import { avatarAt, thumbAt } from '@/lib/img';
import { useUrlHashState } from '@/lib/use-url-hash-state';
import { categoryHref, localizedCategoryLabel } from '@/lib/streams/categories';
import { boxArtAt, type CategoryDirectoryRow } from '@/lib/streams/category-directory-types';

type SortKey = 'live' | 'streams' | 'recent';

/** Tiles per page. Six rows of the widest wall. */
const PAGE = 42;

/**
 * Cover art for the stream-type tiles. There is no box art for 雑談 or 歌枠,
 * so each type gets one illustration of its own — generated once through the
 * Codex CLI's image tool (the same `codex exec` path the subtitle backfill
 * uses; brief: near-black ground, the type's two palette hues washed from
 * opposite corners, one iconic object low in the frame, no text) and
 * committed under `public/category-covers/<type>.jpg` at 570×760. The tile
 * overlays the name itself, so the art stays text-free and the label follows
 * the viewer's locale. A type missing here draws the CSS cover instead.
 */
const TYPE_COVER_ASSETS: Partial<Record<string, string>> = {
  chat: '/category-covers/chat.jpg',
  karaoke: '/category-covers/karaoke.jpg',
  collab: '/category-covers/collab.jpg',
  watchalong: '/category-covers/watchalong.jpg',
  freechat: '/category-covers/freechat.jpg',
  other: '/category-covers/other.jpg',
};

/** Palette hue pairs for the CSS type covers, keyed by type value. */
const TYPE_COVER_HUES: Record<string, [string, string]> = {
  chat: ['var(--ts-pal-pink)', 'var(--ts-pal-violet)'],
  karaoke: ['var(--ts-pal-coral)', 'var(--ts-pal-pink)'],
  collab: ['var(--ts-pal-amber)', 'var(--ts-pal-coral)'],
  watchalong: ['var(--ts-pal-cyan)', 'var(--ts-pal-blue)'],
  freechat: ['var(--ts-pal-violet)', 'var(--ts-pal-blue)'],
  other: ['var(--ts-pal-emerald)', 'var(--ts-pal-cyan)'],
};

const TYPE_EN: Record<string, string> = {
  chat: 'Just chatting',
  karaoke: 'Karaoke',
  collab: 'Collab',
  watchalong: 'Watchalong',
  freechat: 'Free chat',
  other: 'Other',
};

interface Props {
  rows: CategoryDirectoryRow[];
}

/**
 * The category wall — a Twitch-style portrait grid of every game and stream
 * type, live ones first.
 *
 * Client-side search, sort and paging over rows the server already rendered,
 * the same shape as the channel directory: the full list is ~900 rows of a
 * few fields each, small enough to ship once, and a `?q=` round-trip would
 * re-render the same payload through the dynamic route for every keystroke.
 * Only one page of tiles mounts; search still sees every category.
 */
export function CategoryWall({ rows }: Props) {
  const { t, locale } = useI18n();
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<SortKey>('live');
  const [page, setPage] = useState(1);
  const browseSection = useRef<HTMLElement>(null);
  useUrlHashState(
    { q: search, sort: sort === 'live' ? null : sort, page: page > 1 ? String(page) : null },
    (params) => {
      setSearch(params.get('q') ?? '');
      const restoredSort = params.get('sort');
      if (restoredSort === 'streams' || restoredSort === 'recent') setSort(restoredSort);
      const restoredPage = Number(params.get('page'));
      if (Number.isInteger(restoredPage) && restoredPage > 1) setPage(restoredPage);
    },
  );

  const collator = useMemo(() => new Intl.Collator(locale), [locale]);
  const sortOptions = useMemo<SelectOption[]>(
    () => [
      { value: 'live', label: t('categories.sortLive') },
      { value: 'streams', label: t('categories.sortStreams') },
      { value: 'recent', label: t('categories.sortRecent') },
    ],
    [t],
  );

  // Localized once per row so search matches what the viewer reads (歌枠 on
  // a Japanese UI, "Karaoke" on an English one) as well as the stored label.
  const labelled = useMemo(
    () =>
      rows.map((r) => ({
        row: r,
        label: r.kind === 'type' ? localizedCategoryLabel(r.value, r.label, t) : r.label,
      })),
    [rows, t],
  );

  const sorted = useMemo(() => {
    const list = [...labelled];
    const byStreams = (a: (typeof list)[number], b: (typeof list)[number]) =>
      b.row.streams - a.row.streams || collator.compare(a.label, b.label);
    if (sort === 'recent') {
      list.sort(
        (a, b) =>
          (b.row.lastAt ?? '').localeCompare(a.row.lastAt ?? '') || byStreams(a, b),
      );
    } else if (sort === 'streams') {
      list.sort(byStreams);
    } else {
      list.sort((a, b) => b.row.live - a.row.live || byStreams(a, b));
    }
    return list;
  }, [labelled, sort, collator]);

  const q = search.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      q
        ? sorted.filter(
            ({ row, label }) =>
              label.toLowerCase().includes(q) || row.label.toLowerCase().includes(q),
          )
        : sorted,
    [sorted, q],
  );

  const liveRows = useMemo(() => (q ? [] : sorted.filter((x) => x.row.live > 0)), [sorted, q]);
  const browseRows = useMemo(
    () =>
      liveRows.length > 0 && sort === 'live'
        ? filtered.filter((x) => x.row.live === 0)
        : filtered,
    [filtered, liveRows.length, sort],
  );
  const lastPage = Math.max(1, Math.ceil(browseRows.length / PAGE));
  const currentPage = Math.min(page, lastPage);
  const visible = browseRows.slice((currentPage - 1) * PAGE, currentPage * PAGE);
  const changePage = (n: number) => {
    setPage(n);
    browseSection.current?.scrollIntoView({ block: 'start' });
    browseSection.current?.focus({ preventScroll: true });
  };

  return (
    <div className="ts-catwall">
      <div className="ts-catwall-toolbar">
        <span className="ts-catwall-toolbar__spacer" />
        <FilterSelect
          className="ts-catwall-select"
          label={t('categories.sort')}
          ariaLabel={t('categories.sortAria')}
          value={sort}
          defaultValue="live"
          options={sortOptions}
          onSelect={(v) => {
            setSort(v as SortKey);
            setPage(1);
          }}
        />
        <div className="ts-catwall-search">
          <span className="ts-catwall-search__icon" aria-hidden>
            <Icon name="search" size={15} stroke={2} />
          </span>
          <input
            type="search"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
            placeholder={t('categories.searchPlaceholder')}
            className="ts-search-input"
            aria-label={t('categories.searchAria')}
          />
        </div>
      </div>

      {liveRows.length > 0 && sort === 'live' && (
        <section className="ts-catwall-band">
          <h2 className="ts-catwall-band__head">
            <span className="ts-catwall-band__label">{t('home.liveNow')}</span>
            <span className="ts-catwall-band__count">{liveRows.length}</span>
            <span className="ts-catwall-band__rule" aria-hidden />
          </h2>
          <ul className="ts-catwall-grid">
            {liveRows.map(({ row, label }) => (
              <CategoryTile key={row.key} row={row} label={label} />
            ))}
          </ul>
        </section>
      )}

      {filtered.length === 0 ? (
        <div className="ts-cs-empty">
          <Icon name="search" size={26} stroke={1.4} />
          <span>{t('categories.noResultsFor', { query: search.trim() })}</span>
          <button type="button" className="ts-catwall-clear" onClick={() => setSearch('')}>
            <Icon name="x" size={12} />
            {t('categories.clearSearch')}
          </button>
        </div>
      ) : browseRows.length > 0 ? (
        <section className="ts-catwall-band" ref={browseSection} tabIndex={-1}>
          <h2 className="ts-catwall-band__head">
            <span className="ts-catwall-band__label">{t('categories.all')}</span>
            <span className="ts-catwall-band__count">{browseRows.length}</span>
            <span className="ts-catwall-band__rule" aria-hidden />
          </h2>
          <ul className="ts-catwall-grid">
            {visible.map(({ row, label }) => (
              <CategoryTile key={row.key} row={row} label={label} />
            ))}
          </ul>
          <CollectionPager
            mode="pages"
            ariaLabel={t('search.paginationAria')}
            page={currentPage}
            lastPage={lastPage}
            onPageChange={changePage}
            total={browseRows.length}
            pageSize={PAGE}
        locale={locale}
        prevLabel={t('pager.prev')}
        nextLabel={t('pager.next')}
        jumpLabel={t('pager.jump')}
        jumpAria={t('pager.jumpAria')}
        jumpGo={t('pager.jumpGo')}
        gapLabel={t('pager.gap')}
        pageAria={(n) => t('pager.pageAria', { page: n })}
        rangeLabel={(from, to, total) => t('pager.range', { from, to, total })}
          />
        </section>
      ) : null}
    </div>
  );
}

/**
 * Memoized for the same reason the channel tile is: typing in the search
 * field must not re-derive art URLs for every category on every keystroke.
 */
const CategoryTile = memo(function CategoryTile({
  row,
  label,
}: {
  row: CategoryDirectoryRow;
  label: string;
}) {
  const { t, locale } = useI18n();
  const lead = row.liveChannels[0];
  // Ring colour: the palette bucket of whoever is live here, else a stable
  // bucket from the category key so the same game always glows the same hue.
  const accent = lead ? accentFor(lead) : accentFor({ id: row.key, accentColor: null });
  // App locale, never the runtime default: the server formats with Node's
  // (en-US) and a de/fr/ru browser would re-format `4,247` as `4.247` on
  // hydration — a React #418 text mismatch on the first row of tiles.
  const nf = useMemo(() => new Intl.NumberFormat(locale), [locale]);

  return (
    <li className="ts-catwall-tile">
      <HoverableLink
        href={categoryHref(row.value)}
        prefetch={false}
        className={`ts-catwall-tile__link${row.live > 0 ? ' is-live' : ''}`}
        style={{ ['--row-accent' as string]: accent }}
      >
        <span className="ts-catwall-tile__art">
          <TileArt row={row} label={label} />
          {row.live > 0 && (
            <span className="ts-catwall-tile__badge">
              <span className="ts-catwall-tile__badge-dot" aria-hidden />
              {t('categories.liveBadge', { count: row.live })}
            </span>
          )}
          {row.liveChannels.length > 0 && (
            <>
              <span className="ts-catwall-tile__scrim" aria-hidden />
              <span className="ts-catwall-tile__avatars">
                {row.liveChannels.map((c) => {
                  const src = avatarAt(c.avatarUrl, 48);
                  return src ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      key={c.id}
                      src={src}
                      alt={c.displayName}
                      title={c.displayName}
                      className="ts-catwall-tile__avatar"
                      loading="lazy"
                      decoding="async"
                      referrerPolicy="no-referrer"
                    />
                  ) : (
                    <span
                      key={c.id}
                      className="ts-catwall-tile__avatar ts-catwall-tile__avatar--fallback"
                      title={c.displayName}
                      style={{ ['--row-accent' as string]: accentFor(c) }}
                    >
                      {c.displayName.slice(0, 1)}
                    </span>
                  );
                })}
              </span>
            </>
          )}
        </span>
        <span className="ts-catwall-tile__name">{label}</span>
        <span className="ts-catwall-tile__meta">
          {row.live > 0 ? (
            <>
              <span className="ts-livedot ts-catwall-tile__dot" aria-hidden />
              <span className="ts-catwall-tile__live">{t('categories.live', { count: row.live })}</span>
              <span className="ts-catwall-tile__sep" aria-hidden>·</span>
              <span className="ts-catwall-tile__total">{t('categories.streams', { count: nf.format(row.streams) })}</span>
            </>
          ) : (
            <>
              <span className="ts-catwall-tile__total">{t('categories.streams', { count: nf.format(row.streams) })}</span>
              {row.lastAt && (
                <>
                  <span className="ts-catwall-tile__sep" aria-hidden>·</span>
                  <span className="ts-catwall-tile__when"><LocalTime date={row.lastAt} mode="auto" /></span>
                </>
              )}
            </>
          )}
        </span>
      </HoverableLink>
    </li>
  );
});

/**
 * Three art sources, in order of preference: Twitch box art for a matched
 * game; the type's own cover (asset if present, CSS otherwise); a 2×2 mosaic
 * of the category's latest thumbnails. A game with neither art nor
 * thumbnails gets a typographic placeholder in its accent.
 */
function TileArt({ row, label }: { row: CategoryDirectoryRow; label: string }) {
  if (row.kind === 'game' && row.boxArtUrl) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={boxArtAt(row.boxArtUrl, 285, 380)}
        srcSet={`${boxArtAt(row.boxArtUrl, 285, 380)} 1x, ${boxArtAt(row.boxArtUrl, 570, 760)} 2x`}
        alt=""
        className="ts-catwall-tile__img"
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
      />
    );
  }
  if (row.kind === 'type') {
    const asset = TYPE_COVER_ASSETS[row.value];
    const [a, b] = TYPE_COVER_HUES[row.value] ?? TYPE_COVER_HUES.other!;
    return (
      <span
        className={`ts-catwall-tile__cover${asset ? ' has-art' : ''}`}
        style={{ ['--cover-a' as string]: a, ['--cover-b' as string]: b }}
      >
        {asset && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={asset} alt="" className="ts-catwall-tile__img" loading="lazy" decoding="async" />
        )}
        <span className="ts-catwall-tile__cover-name">{row.label}</span>
        <span className="ts-catwall-tile__cover-sub">{TYPE_EN[row.value] ?? label}</span>
      </span>
    );
  }
  if (row.thumbs.length > 0) {
    return <ThumbnailMosaic thumbs={row.thumbs} label={label} />;
  }
  return <CategoryPlaceholder label={label} />;
}

function ThumbnailMosaic({ thumbs, label }: { thumbs: string[]; label: string }) {
  const [visible, setVisible] = useState(() =>
    thumbs.slice(0, 4).map((url, id) => ({ id, url })),
  );

  if (visible.length === 0) return <CategoryPlaceholder label={label} />;

  return (
    <span className="ts-catwall-tile__mosaic" data-n={visible.length} aria-hidden>
      {visible.map(({ id, url }) => (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          key={id}
          src={thumbAt(url, 'mq') ?? url}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setVisible((current) => current.filter((item) => item.id !== id))}
        />
      ))}
    </span>
  );
}

function CategoryPlaceholder({ label }: { label: string }) {
  return (
    <span className="ts-catwall-tile__placeholder" aria-hidden>
      {label}
    </span>
  );
}

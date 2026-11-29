import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { pageCount, readPage } from '@/lib/pagination';
import { avatarAt, thumbAt } from '@/lib/img';
import { translate, type Locale } from '@/lib/i18n';
import { getRequestLocale, tFor } from '@/lib/i18n-server';
import { getRouteAlternates } from '@/lib/site-meta';
import { ConsolePageShell } from '@/components/console/page-shell';
import { CollectionPager } from '@/components/collection';
import { Icon } from '@/components/console/icon';
import { LocalTime } from '@/components/local-time';
import { AvailabilityBadge, availabilityTone } from '@/components/members-only-badge';
import { deriveStreamDisplayState } from '@/lib/streams/display-state';
import { readBranchParam, readGameParam } from '@/lib/streams/game-filters';
import { categoryHref, getCategoryLabel } from '@/lib/streams/categories';
import {
  runSearch,
  isSearchTab,
  SEARCH_PAGE_SIZE,
  type SearchClipHit,
  type SearchStreamHit,
  type SearchTab,
  type SongIndexEntry,
} from '@/lib/search/queries';
import { pageSearchQuery } from '@/lib/search/page-query';
import { isSearchBusyError } from '@/lib/search/budget-error';
import './search.css';
import { platformLabel as platformLabelFor } from '@/lib/platform-links';
import { formatTimecode } from '@/lib/utils';

interface Props {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export const dynamic = 'force-dynamic';

// A results page is an uncached render costing up to eight queries, so it is
// kept out of the index (robots.txt disallows /search as well). The empty
// search page stays indexable.
export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  const query = pageSearchQuery(first((await searchParams).q));
  return {
    alternates: { canonical: getRouteAlternates('/search').canonical },
    ...(query.length > 0 ? { robots: { index: false, follow: false } } : {}),
  };
}

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

export default async function SearchPage({ searchParams }: Props) {
  const locale = await getRequestLocale();
  const t = tFor(locale);
  const params = await searchParams;
  // Page offsets are bounded by readPage; the query by pageSearchQuery.
  const query = pageSearchQuery(first(params.q));
  const tabParam = first(params.tab);
  const tab: SearchTab = isSearchTab(tabParam) ? tabParam : 'all';
  const page = readPage(first(params.page));
  // Why: preserve home-page filter context so navigating /?branch=jp → /search
  // doesn't silently drop the user's branch/game selection. The query itself
  // is not filtered by these — we only round-trip them in the URL via hidden
  // form inputs so the breadcrumb back-trip lands in the same view.
  const branch = readBranchParam(params.branch);
  const game = readGameParam(params.game);
  return (
    <ConsolePageShell
      crumb={[{ label: t('nav.explore'), href: '/' }, { label: t('search.title') }]}
      breadcrumbAriaLabel={t('breadcrumb.aria')}
      title={t('search.title')}
      sub={query.length > 0 ? t('search.resultsFor', { query }) : undefined}
    >
      <form className="ts-search-form">
        <span className="ts-search-form__icon" aria-hidden>
          <Icon name="search" size={16} />
        </span>
        <input
          name="q"
          defaultValue={query}
          placeholder={t('search.pagePlaceholder')}
          // Only on the empty page. On a results page the phone keyboard
          // would pop up over the very results the visitor came for.
          autoFocus={query.length === 0}
          aria-label={t('search.aria')}
          className="ts-search-form__input"
        />
        {/* A new query stays on the tab being looked at. Page is dropped:
            page 3 of the old query means nothing for the new one. */}
        {tab !== 'all' && <input type="hidden" name="tab" value={tab} />}
        {branch && <input type="hidden" name="branch" value={branch.toLowerCase()} />}
        {game && <input type="hidden" name="game" value={game} />}
      </form>
      {query.length === 0 ? (
        <ZeroQueryState t={t} branch={branch} game={game} />
      ) : (
        <Results q={query} locale={locale} tab={tab} page={page} branch={branch} game={game} />
      )}
    </ConsolePageShell>
  );
}

type T = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) => string;

function buildHref(base: string, branch: 'JP' | 'EN' | null, game: string | null): string {
  const u = new URLSearchParams();
  if (branch) u.set('branch', branch.toLowerCase());
  if (game) u.set('game', game);
  const qs = u.toString();
  return qs ? `${base}?${qs}` : base;
}

interface SearchContext {
  branch: 'JP' | 'EN' | null;
  game: string | null;
}

/**
 * `/search` URL for a tab + page, keeping the query intact — and the
 * branch/game context the page round-trips (see `SearchPage`), which tabs and
 * the pager used to drop.
 */
function searchHref(
  q: string,
  tab: SearchTab,
  page = 1,
  { branch, game }: SearchContext = { branch: null, game: null },
): string {
  const u = new URLSearchParams({ q });
  if (tab !== 'all') u.set('tab', tab);
  if (page > 1) u.set('page', String(page));
  if (branch) u.set('branch', branch.toLowerCase());
  if (game) u.set('game', game);
  return `/search?${u.toString()}`;
}

function ZeroQueryState({
  t,
  branch,
  game,
}: {
  t: T;
  branch: 'JP' | 'EN' | null;
  game: string | null;
}) {
  return (
    <div className="ts-search-zero">
      <h2 className="ts-search-zero__title">{t('search.zeroQueryTitle')}</h2>
      <p className="ts-search-zero__help">{t('search.zeroQueryHelp')}</p>
      <div className="ts-search-zero__links">
        <Link href={buildHref('/channels', branch, game)} className="ts-search-zero__link">
          {t('search.zeroQueryGoChannels')} →
        </Link>
        <Link href={buildHref('/streams/upcoming', branch, game)} className="ts-search-zero__link">
          {t('search.zeroQueryGoUpcoming')} →
        </Link>
        <Link href="/clips" className="ts-search-zero__link">
          {t('search.zeroQueryGoClips')} →
        </Link>
      </div>
    </div>
  );
}

const TAB_LABEL_KEYS = {
  all: 'search.tabAll',
  channels: 'search.tabChannels',
  streams: 'search.tabStreams',
  archive: 'search.tabArchive',
  songs: 'search.tabSongs',
  clips: 'search.tabClips',
  clippers: 'search.tabClippers',
} as const satisfies Record<SearchTab, Parameters<typeof translate>[1]>;

async function Results({
  q,
  locale,
  tab,
  page,
  branch,
  game,
}: {
  q: string;
  locale: Locale;
  tab: SearchTab;
  page: number;
  branch: 'JP' | 'EN' | null;
  game: string | null;
}) {
  const t = tFor(locale);
  const ctx: SearchContext = { branch, game };
  const tabs = (
    <nav className="ts-search-tabs" aria-label={t('search.tabsAria')}>
      {(Object.keys(TAB_LABEL_KEYS) as SearchTab[]).map((key) => (
        <Link
          key={key}
          href={searchHref(q, key, 1, ctx)}
          prefetch={false}
          className={`ts-search-tab${key === tab ? ' is-active' : ''}`}
          aria-current={key === tab ? 'page' : undefined}
        >
          {t(TAB_LABEL_KEYS[key])}
        </Link>
      ))}
    </nav>
  );

  // Only the search itself is guarded: the past-end redirect below must keep
  // throwing Next's redirect signal, never land in this catch.
  let r: Awaited<ReturnType<typeof runSearch>>;
  try {
    r = await runSearch(q, { tab, page });
  } catch (error) {
    // The D1 search budget refused this request (cloudflare/search-budget.ts).
    if (!isSearchBusyError(error)) throw error;
    return (
      <>
        {tabs}
        <div className="ts-search-busy" role="status">
          <p className="ts-search-noresult__title">{t('search.busyTitle')}</p>
          <p className="ts-search-noresult__hint">{t('search.busyHelp')}</p>
          <div className="ts-search-noresult__links">
            <Link href={buildHref('/channels', branch, game)} className="ts-search-zero__link">
              {t('search.zeroQueryGoChannels')} →
            </Link>
            <Link href={buildHref('/streams/upcoming', branch, game)} className="ts-search-zero__link">
              {t('search.zeroQueryGoUpcoming')} →
            </Link>
          </div>
        </div>
      </>
    );
  }
  const total = tab === 'archive' ? r.archive.total : tab === 'songs' ? r.songs.total : tab === 'clips' ? r.clips.total : null;
  if (total !== null && page > pageCount(total, SEARCH_PAGE_SIZE)) {
    redirect(searchHref(q, tab, pageCount(total, SEARCH_PAGE_SIZE), ctx));
  }

  // A focused tab past its last page legitimately returns nothing. Treating
  // that as "no results" would tell a reader their query matched nothing when
  // it matched thousands — keep the section (and its pager) so they can walk
  // back instead.
  const pagedPastEnd = tab !== 'all' && page > 1;
  const hasResults =
    pagedPastEnd ||
    r.channels.length > 0 ||
    r.categories.length > 0 ||
    r.live.length > 0 ||
    r.upcoming.length > 0 ||
    r.archive.rows.length > 0 ||
    r.songs.rows.length > 0 ||
    r.clips.rows.length > 0 ||
    r.clipChannels.length > 0;

  if (!hasResults) {
    return (
      <>
        {tabs}
        <div className="ts-search-noresult">
          <span className="ts-search-noresult__icon" aria-hidden>
            <Icon name="search" size={30} />
          </span>
          <p className="ts-search-noresult__title">{t('search.noResults', { query: q })}</p>
          <p className="ts-search-noresult__hint">{t('search.noResultsHint')}</p>
          <div className="ts-search-noresult__links">
            <Link href={buildHref('/channels', branch, game)} className="ts-search-zero__link">
              {t('search.zeroQueryGoChannels')} →
            </Link>
            <Link href={buildHref('/streams/upcoming', branch, game)} className="ts-search-zero__link">
              {t('search.zeroQueryGoUpcoming')} →
            </Link>
          </div>
        </div>
      </>
    );
  }

  const showAliasHint = r.aliasLabel !== null && r.channels.length > 0;

  return (
    <>
      {tabs}
      <div className="ts-search-results">
        {r.channels.length > 0 && (
          <Section
            title={t('search.channelsWithCount', { count: r.channels.length })}
            moreHref={tab === 'all' && r.channels.length >= 8 ? searchHref(q, 'channels', 1, ctx) : null}
            moreLabel={t('search.seeAll')}
          >
            {showAliasHint && (
              <p className="ts-search-alias-hint">
                {t('search.aliasGroupHint', { group: r.aliasLabel! })}
              </p>
            )}
            <div className="ts-search-channels">
              {r.channels.map((c) => (
                <Link
                  key={c.id}
                  href={`/channel/${c.slug}`}
                  prefetch={false}
                  className="ts-search-channel"
                >
                  {c.avatarUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={avatarAt(c.avatarUrl, 72) ?? undefined}
                      alt=""
                      className="ts-search-channel__avatar"
                      loading="lazy"
                      decoding="async"
                      referrerPolicy="no-referrer"
                    />
                  ) : (
                    <span
                      className="ts-search-channel__avatar ts-search-channel__avatar--empty"
                      aria-hidden
                    />
                  )}
                  <span className="ts-search-channel__text">
                    <span className="ts-search-channel__name">{c.displayName}</span>
                    <span className="ts-search-channel__handle">@{c.slug}</span>
                  </span>
                </Link>
              ))}
            </div>
          </Section>
        )}

        {r.categories.length > 0 && (
          <Section title={t('search.categoriesWithCount', { count: r.categories.length })}>
            <p className="ts-search-alias-hint">{t('search.categoryHint')}</p>
            <div className="ts-search-categories">
              {r.categories.map((c) => (
                <Link
                  key={`${c.kind}:${c.value}`}
                  href={categoryHref(c.value)}
                  prefetch={false}
                  className="ts-search-category"
                >
                  <span className="ts-search-category__label">
                    {getCategoryLabel(c.value, locale)}
                  </span>
                  {c.count > 0 && (
                    <span className="ts-search-category__count">{c.count}</span>
                  )}
                </Link>
              ))}
            </div>
          </Section>
        )}

        <StreamGroup
          title={t('search.sectionLive')}
          count={r.live.length}
          rows={r.live}
          locale={locale}
        />
        <StreamGroup
          title={t('search.sectionUpcoming')}
          count={r.upcoming.length}
          rows={r.upcoming}
          locale={locale}
        />

        {(r.archive.rows.length > 0 || (tab === 'archive' && page > 1)) && (
          <Section
            title={t('search.sectionPast')}
            count={r.archive.total}
            moreHref={
              tab === 'all' && r.archive.total > r.archive.rows.length
                ? searchHref(q, 'archive', 1, ctx)
                : null
            }
            moreLabel={t('search.seeAllCount', { count: r.archive.total })}
          >
            <div className="ts-search-streams">
              {r.archive.rows.map((s) => (
                <SearchStreamRow key={s.id} stream={s} t={t} />
              ))}
            </div>
            {tab === 'archive' && (
              <Pager
                q={q}
                tab="archive"
                page={page}
                ctx={ctx}
                total={r.archive.total}
                locale={locale}
                t={t}
              />
            )}
          </Section>
        )}

        {(r.songs.rows.length > 0 || (tab === 'songs' && page > 1)) && (
          <Section
            title={t('search.sectionSongs')}
            count={r.songs.total}
            moreHref={
              tab === 'all' && r.songs.total > r.songs.rows.length
                ? searchHref(q, 'songs', 1, ctx)
                : null
            }
            moreLabel={t('search.seeAllCount', { count: r.songs.total })}
          >
            <div className="ts-search-songs">
              {r.songs.rows.map((song) => (
                <SearchSongRow key={song.id} song={song} t={t} />
              ))}
            </div>
            {tab === 'songs' && (
              <Pager
                q={q}
                tab="songs"
                page={page}
                ctx={ctx}
                total={r.songs.total}
                locale={locale}
                t={t}
              />
            )}
          </Section>
        )}

        {(r.clips.rows.length > 0 || (tab === 'clips' && page > 1)) && (
          <Section
            title={t('search.sectionClips')}
            // The whole match count, like every other section — the page's
            // row count read as "only N clips match".
            count={r.clips.total}
            moreHref={tab === 'all' && r.clips.hasNext ? searchHref(q, 'clips', 1, ctx) : null}
            moreLabel={t('search.seeAll')}
          >
            <div className="ts-search-streams">
              {r.clips.rows.map((c) => (
                <SearchClipRow key={c.id} clip={c} t={t} />
              ))}
            </div>
            {tab === 'clips' && (
              <Pager
                q={q}
                tab="clips"
                page={page}
                ctx={ctx}
                total={r.clips.total}
                locale={locale}
                t={t}
              />
            )}
          </Section>
        )}

        {r.clipChannels.length > 0 && (
          <Section
            title={t('search.sectionClippers')}
            count={r.clipChannels.length}
            moreHref={
              tab === 'all' && r.clipChannels.length >= 4 ? searchHref(q, 'clippers', 1, ctx) : null
            }
            moreLabel={t('search.seeAll')}
          >
            <div className="ts-search-channels">
              {r.clipChannels.map((c) => (
                <Link
                  key={c.id}
                  href={`/clips/channel/${encodeURIComponent(c.platformChannelId)}`}
                  prefetch={false}
                  className="ts-search-channel"
                >
                  {c.avatarUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={avatarAt(c.avatarUrl, 72) ?? undefined}
                      alt=""
                      className="ts-search-channel__avatar"
                      loading="lazy"
                      decoding="async"
                      referrerPolicy="no-referrer"
                    />
                  ) : (
                    <span
                      className="ts-search-channel__avatar ts-search-channel__avatar--empty"
                      aria-hidden
                    />
                  )}
                  <span className="ts-search-channel__text">
                    <span className="ts-search-channel__name">
                      {c.displayName ?? t('clips.unknownClipper')}
                    </span>
                    <span className="ts-search-channel__handle">
                      {t('search.clipperClipCount', { count: c.clipCount })}
                    </span>
                  </span>
                </Link>
              ))}
            </div>
          </Section>
        )}
      </div>
    </>
  );
}

/**
 * One song hit. The subtitle carries the original artist and the number of
 * members who have performed it — the two things that separate 「アイドル」
 * the YOASOBI cover everyone sang from a one-off, and neither of which is
 * visible from the title alone.
 */
function SearchSongRow({ song, t }: { song: SongIndexEntry; t: T }) {
  const meta = [
    song.isVspoOriginal ? t('search.songOriginal') : song.artist,
    t('search.songPerformanceCount', {
      count: song.performanceCount,
      plural: song.performanceCount === 1 ? '' : 's',
    }),
  ].filter(Boolean);
  return (
    <Link href={`/songs/${song.id}`} prefetch={false} className="ts-search-song">
      <span className="ts-search-song__glyph" aria-hidden>
        <Icon name="music" size={18} />
      </span>
      <span className="ts-search-song__body">
        <span className="ts-search-song__title">{song.title}</span>
        <span className="ts-search-song__meta">{meta.join(' · ')}</span>
      </span>
    </Link>
  );
}

function Section({
  title,
  count,
  moreHref,
  moreLabel,
  children,
}: {
  title: string;
  count?: number;
  moreHref?: string | null;
  moreLabel?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="ts-search-section">
      <h2 className="ts-search-section__head">
        <span>{title}</span>
        {count !== undefined && <span className="ts-search-section__count">{count}</span>}
        {moreHref && (
          <Link href={moreHref} prefetch={false} className="ts-search-section__more">
            {moreLabel} →
          </Link>
        )}
      </h2>
      {children}
    </section>
  );
}

/** Numbered pager for each focused, paginated search tab. */
function Pager({
  q,
  tab,
  page,
  ctx,
  total,
  locale,
  t,
}: {
  q: string;
  tab: SearchTab;
  page: number;
  ctx: SearchContext;
  total: number;
  locale: Locale;
  t: T;
}) {
  const lastPage = pageCount(total, SEARCH_PAGE_SIZE);
  return (
    <CollectionPager
      mode="pages"
      ariaLabel={t('search.paginationAria')}
      page={page}
      lastPage={lastPage}
      pageHref={(n) => searchHref(q, tab, n, ctx)}
      total={total}
      pageSize={SEARCH_PAGE_SIZE}
      locale={locale}
      prevLabel={t('pager.prev')}
      nextLabel={t('pager.next')}
      jumpLabel={t('pager.jump')}
      jumpAria={t('pager.jumpAria')}
      jumpGo={t('pager.jumpGo')}
      gapLabel={t('pager.gap')}
      pageAria={(n) => t('pager.pageAria', { page: n })}
      rangeLabel={(from, to, all) => t('pager.range', { from, to, total: all })}
    />
  );
}

function StreamGroup({
  title,
  count,
  rows,
  locale,
}: {
  title: string;
  count: number;
  rows: SearchStreamHit[];
  locale: Locale;
}) {
  const t = tFor(locale);
  if (rows.length === 0) return null;
  return (
    <Section title={title} count={count}>
      <div className="ts-search-streams">
        {rows.map((s) => (
          <SearchStreamRow key={s.id} stream={s} t={t} />
        ))}
      </div>
    </Section>
  );
}

function SearchStreamRow({ stream: s, t }: { stream: SearchStreamHit; t: T }) {
  const href = `/watch/${s.platform}/${s.platformVideoId}`;
  const platformLabel = platformLabelFor(s.platform);
  const state = deriveStreamDisplayState(s);
  const thumbSrc = thumbAt(s.thumbnailUrl, 'mq');
  const avatarSrc = avatarAt(s.channelAvatarUrl, 48);
  return (
    <Link href={href} prefetch={false} className="ts-search-result">
      <span className="ts-search-result__thumb">
        {thumbSrc ? (
          // Plain img not next/image so the browser hits the platform CDN
          // directly — the image-size helper picks an appropriate variant.
          // eslint-disable-next-line @next/next/no-img-element
          <img src={thumbSrc} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" />
        ) : (
          <span className="ts-search-result__thumb-empty">{t('stream.noThumbnail')}</span>
        )}
        {state === 'live' ? (
          <span className="ts-badge ts-badge--status ts-badge--live">{t('watch.statusLive')}</span>
        ) : null}
        <span
          className={`ts-badge ts-badge--platform ts-platform ${
            s.platform === 'youtube' ? 'ts-platform--youtube' : 'ts-platform--twitch'
          }`}
        >
          {platformLabel}
        </span>
        {availabilityTone(s) === 'unavailable' ? (
          <AvailabilityBadge tone="unavailable" variant="search" label={t('stream.unavailableBadge')} />
        ) : availabilityTone(s) === 'members' ? (
          <AvailabilityBadge tone="members" variant="search" label={t('stream.membersOnlyBadge')} />
        ) : null}
      </span>
      <span className="ts-search-result__body">
        <span className="ts-search-result__title">{s.title}</span>
        <span className="ts-search-result__channel">
          {avatarSrc && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={avatarSrc}
              alt=""
              className="ts-search-result__avatar"
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
            />
          )}
          <span className="ts-search-result__channel-name">{s.channelDisplayName}</span>
        </span>
        <span className="ts-search-result__meta">
          <SearchStreamTime stream={s} t={t} />
        </span>
      </span>
    </Link>
  );
}

function SearchStreamTime({ stream: s, t }: { stream: SearchStreamHit; t: T }) {
  const state = deriveStreamDisplayState(s);
  if (state === 'live' && s.actualStartAt) {
    return (
      <>
        <LocalTime date={s.actualStartAt} mode="time" /> {t('watch.relatedStartedSuffix')}
      </>
    );
  }
  if (
    (state === 'starting-soon' || state === 'waiting' || state === 'scheduled') &&
    s.scheduledStartAt
  ) {
    return (
      <>
        {t('stream.scheduledPrefix')} <LocalTime date={s.scheduledStartAt} mode="datetime" />
      </>
    );
  }
  if (state === 'ended' && s.actualEndAt) {
    return (
      <>
        <LocalTime date={s.actualEndAt} mode="auto" /> {t('stream.endedSuffix')}
      </>
    );
  }
  return null;
}

/** Clips reuse the stream row: same 16:9 thumb, title, uploader, timestamp. */
function SearchClipRow({ clip: c, t }: { clip: SearchClipHit; t: T }) {
  const thumbSrc = thumbAt(c.thumbnailUrl, 'mq');
  const avatarSrc = avatarAt(c.clipChannelAvatarUrl, 48);
  return (
    <Link
      href={`/watch/youtube/${c.platformVideoId}`}
      prefetch={false}
      className="ts-search-result"
    >
      <span className="ts-search-result__thumb">
        {thumbSrc ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={thumbSrc} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" />
        ) : (
          <span className="ts-search-result__thumb-empty">{t('stream.noThumbnail')}</span>
        )}
        {c.isShort && <span className="ts-badge ts-badge--status">SHORTS</span>}
        {c.durationSeconds !== null && c.durationSeconds > 0 && (
          <span className="ts-search-result__duration">{formatTimecode(c.durationSeconds)}</span>
        )}
      </span>
      <span className="ts-search-result__body">
        <span className="ts-search-result__title">{c.title}</span>
        <span className="ts-search-result__channel">
          {avatarSrc && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={avatarSrc}
              alt=""
              className="ts-search-result__avatar"
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
            />
          )}
          <span className="ts-search-result__channel-name">
            {c.clipChannelName ?? t('clips.unknownClipper')}
          </span>
        </span>
        <span className="ts-search-result__meta">
          {c.publishedAt && <LocalTime date={c.publishedAt} mode="auto" />}
        </span>
      </span>
    </Link>
  );
}

import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { getSession } from '@/lib/auth/session';
import { loginHref } from '@/lib/auth/login-href';
import {
  countWatchHistory,
  listWatchHistory,
  listWatchHistoryChannels,
  type WatchHistoryItem,
} from '@/lib/watch-history/queries';
import { ArchiveFilterBar } from '@/components/archive-filter-bar';
import { CollectionEmpty, CollectionHeader, CollectionPager } from '@/components/collection';
import { ConsolePageShell } from '@/components/console/page-shell';
import {
  HISTORY_FACETS,
  buildArchiveHref,
  clearArchiveFilters,
  hasArchiveFilters,
  parseArchiveFilters,
  withArchiveFilter,
} from '@/lib/streams/archive-filters';
import { LocalTime } from '@/components/local-time';
import { translate } from '@/lib/i18n';
import { getRequestLocale, tFor } from '@/lib/i18n-server';
import { avatarAt, thumbAt } from '@/lib/img';
import { ClearHistoryButton, HistoryRow, RemoveHistoryEntryButton } from './_history-actions';
import { formatTimecode } from '@/lib/utils';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getRequestLocale();
  return { title: translate(locale, 'history.title') };
}

/**
 * Where the row's primary link goes. A resumable archive carries `?t=`, which
 * the watch page turns into the player's start position; everything else is a
 * plain watch link. Resume is deliberately opt-in per click rather than
 * applied to every visit to the stream.
 */
function watchHref(item: WatchHistoryItem): string {
  const base = `/watch/${item.stream.platform}/${item.stream.platformVideoId}`;
  return item.resumeSeconds != null ? `${base}?t=${item.resumeSeconds}` : base;
}

const PAGE_SIZE = 40;

interface Props {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * Watch history.
 *
 * The one surface where `?range=` does NOT mean "when the stream ended" — here
 * it is when the viewer watched. `HISTORY_FACETS.timeBasis` declares that and
 * `historyFilters` honours it; nothing about it is left to be inferred from
 * the page, which is how the two bases would quietly drift into meaning the
 * same wrong thing.
 */
export default async function HistoryPage({ searchParams }: Props) {
  const sp = await searchParams;
  const session = await getSession();
  if (!session?.profile) redirect(loginHref('/history', sp));
  const locale = await getRequestLocale(session);
  const t = tFor(locale);

  const filters = parseArchiveFilters(sp, HISTORY_FACETS);
  const [items, total, channels] = await Promise.all([
    listWatchHistory(session.profile.id, {
      limit: PAGE_SIZE,
      offset: (filters.page - 1) * PAGE_SIZE,
      filters,
    }),
    countWatchHistory(session.profile.id, filters),
    listWatchHistoryChannels(session.profile.id),
  ]);
  const lastPage = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const hrefFor = (n: number) =>
    buildArchiveHref('/history', withArchiveFilter(filters, { page: n }));
  if (filters.page > lastPage) redirect(hrefFor(lastPage));

  return (
    <ConsolePageShell
      active="history"
      crumb={[{ label: t('nav.personal') }, { label: t('history.title') }]}
      title={t('history.title')}
      sub={t('history.sub', { count: total })}
      breadcrumbAriaLabel={t('breadcrumb.aria')}
    >
      {channels.length > 0 && (
        <ArchiveFilterBar
          basePath="/history"
          state={filters}
          spec={HISTORY_FACETS}
          facets={{ members: channels }}
        />
      )}

      {items.length === 0 ? (
        <CollectionEmpty
          message={hasArchiveFilters(filters) ? t('filter.zeroTitle') : t('history.empty')}
        >
          {hasArchiveFilters(filters) && (
            <Link
              href={buildArchiveHref('/history', clearArchiveFilters(filters))}
              prefetch={false}
              className="ts-category-empty__link"
            >
              {t('filter.clearAllShort')}
            </Link>
          )}
        </CollectionEmpty>
      ) : (
        <>
          <CollectionHeader
            title={t('history.title')}
            count={total}
            locale={locale}
            action={items.length > 0 ? <ClearHistoryButton /> : undefined}
          />
          <p className="ts-hist-notice">{t('history.notice')}</p>
          <ul className="ts-hist-list">
            {items.map((item) => {
              const href = watchHref(item);
              const thumb = thumbAt(item.stream.thumbnailUrl, 'mq');
              const avatar = avatarAt(item.channel.avatarUrl, 40);
              const percent =
                item.progressRatio != null ? Math.round(item.progressRatio * 100) : null;

              return (
                <HistoryRow key={item.id} className="ts-hist-row">
                  <Link href={href} className="ts-hist-thumb" aria-hidden tabIndex={-1}>
                    {thumb ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={thumb} alt="" loading="lazy" decoding="async" />
                    ) : null}
                    {/* Progress overlay across the bottom of the thumbnail —
                        the position the viewer reached, not the resume point,
                        so rewinding doesn't visually un-watch the stream. */}
                    {percent != null && (
                      <span
                        className="ts-hist-bar"
                        style={{ ['--ts-hist-progress' as string]: `${percent}%` }}
                        aria-hidden
                      />
                    )}
                  </Link>

                  <div className="ts-hist-meta">
                    <Link href={href} className="ts-hist-title">
                      {item.stream.title}
                    </Link>
                    <Link href={`/channel/${item.channel.slug}`} className="ts-hist-channel">
                      {avatar ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={avatar} alt="" width={20} height={20} loading="lazy" />
                      ) : null}
                      <span>{item.channel.displayName}</span>
                    </Link>

                    <div className="ts-hist-facts">
                      {item.positionSeconds == null ? (
                        <span className="ts-nv-pill ts-nv-pill--live">
                          {t('history.liveBadge')}
                        </span>
                      ) : item.completed ? (
                        <span className="ts-nv-pill">{t('history.completed')}</span>
                      ) : percent != null ? (
                        <span className="ts-nv-pill">{t('history.progress', { percent })}</span>
                      ) : null}
                      <span className="ts-hist-time">
                        {t('history.lastWatched')} <LocalTime date={item.lastWatchedAt} mode="datetime" />
                      </span>
                    </div>
                  </div>

                  <div className="ts-hist-actions">
                    <Link href={href} className="ts-hist-resume">
                      {item.resumeSeconds != null
                        ? t('history.resume', { time: formatTimecode(item.resumeSeconds) })
                        : item.completed
                          ? t('history.rewatch')
                          : t('history.watch')}
                    </Link>
                    <RemoveHistoryEntryButton entryId={item.id} />
                  </div>
                </HistoryRow>
              );
            })}
          </ul>
          <CollectionPager
            mode={HISTORY_FACETS.pager}
            ariaLabel={t('history.title')}
            page={filters.page}
            lastPage={lastPage}
            pageHref={hrefFor}
            total={total}
            pageSize={PAGE_SIZE}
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
        </>
      )}
    </ConsolePageShell>
  );
}

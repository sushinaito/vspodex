import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { ConsolePageShell } from '@/components/console/page-shell';
import { ConsoleGrid } from '@/components/console/grid';
import { serializeStream } from '@/components/console/types';
import { CollectionEmpty, CollectionHeader, CollectionPager } from '@/components/collection';
import { ArchiveFilterBar } from '@/components/archive-filter-bar';
import { buildArchiveHref, hasArchiveFilters, parseArchiveFilters, withArchiveFilter, type ArchiveFacetSpec } from '@/lib/streams/archive-filters';
import { getSubtitleArchive, getSubtitleFacets, getSubtitleStats, SUBTITLE_PAGE_SIZE } from '@/lib/subtitles/catalog';
import { localeFromParams } from '@/lib/i18n-route';
import { tFor } from '@/lib/i18n-server';
import { getRouteAlternates } from '@/lib/site-meta';
import { SubtitleQueue } from './_queue';
import { SidebarFeedback } from '@/components/console/sidebar-feedback';
import './subtitles.css';

export const dynamic = 'force-dynamic';
export const maxDuration = 20;
const FACETS: ArchiveFacetSpec = { facets: ['time', 'member', 'dur', 'sort'], timeBasis: 'ended', pager: 'pages' };
interface Props { params: Promise<{ locale: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }
export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const locale = await localeFromParams(params);
  const t = tFor(locale);
  const filtered = Object.keys(await searchParams).length > 0;
  return { title: t('nav.subtitles'), description: t('subtitles.description'), alternates: getRouteAlternates('/subtitles', locale),
    // Facet/page combinations are uncached HTML; keep crawlers on the entry page.
    ...(filtered ? { robots: { index: false, follow: false } } : {}),
  };
}
export default async function SubtitlesPage({ params, searchParams }: Props) {
  const locale = await localeFromParams(params);
  const t = tFor(locale);
  const query = await searchParams;
  const filters = parseArchiveFilters(query, FACETS);
  const type = query.type === 'chat' || query.type === 'other' ? query.type : 'all';
  // Sequential cached reads; the stats/facets keys are shared by all filters.
  const archive = await getSubtitleArchive(filters, type);
  const facets = await getSubtitleFacets();
  const stats = await getSubtitleStats();
  const last = Math.max(1, Math.ceil(archive.total / SUBTITLE_PAGE_SIZE));
  const extra = type === 'all' ? {} : { type };
  const href = (page: number) => buildArchiveHref('/subtitles', withArchiveFilter(filters, { page }), extra);
  if (filters.page !== archive.page) redirect(href(archive.page));
  const nf = new Intl.NumberFormat(locale);
  return <ConsolePageShell className="ts-translation-page" title={t('nav.subtitles')}
    crumb={[{ label: t('nav.explore'), href: '/' }, { label: t('nav.subtitles') }]}
    breadcrumbAriaLabel={t('breadcrumb.aria')}
    sub={t('subtitles.summary', { count: nf.format(facets.total), hours: nf.format(stats.hours), members: stats.members, recent: stats.recent })}>
    <aside className="ts-translation-notice" role="note" aria-labelledby="translation-beta-title">
      <details className="ts-translation-notice__details">
        <summary className="ts-translation-notice__summary">
          <span className="ts-cs-nav-beta">{t('subtitles.beta')}</span>
          <span id="translation-beta-title" className="ts-translation-notice__title">{t('subtitles.betaTitle')}</span>
          <span className="ts-translation-notice__brief">{t('subtitles.betaIntro')}</span>
          <span className="ts-translation-notice__more">{t('subtitles.betaDetails')}</span>
        </summary>
        <div className="ts-translation-notice__body">
          <p>{t('subtitles.betaIntro')}</p>
          <p>{t('subtitles.betaLanguage')}</p>
          <p>{t('subtitles.betaTiming')}</p>
          <p className="ts-translation-notice__quota">{t('subtitles.betaQuota')}</p>
          <SidebarFeedback variant="notice" />
        </div>
      </details>
    </aside>
    <SubtitleQueue />
    <section className="ts-section ts-translation-archive">
      <div className="ts-translation-archive__head">
        <CollectionHeader title={t('subtitles.archive')} count={archive.total} locale={locale} />
        <div className="ts-translation-types" role="group" aria-label={t('subtitles.type')}>
          {(['all', 'chat', 'other'] as const).map((value) => {
            // Catalogue-wide totals from the shared cached stats; they ignore
            // the member/time/length filters, so they are hidden while any of
            // those narrows the list rather than shown as mismatched numbers.
            const total = nf.format(value === 'all' ? facets.total : stats[value]);
            return <Link key={value} prefetch={false}
              href={buildArchiveHref('/subtitles', withArchiveFilter(filters, {}), value === 'all' ? {} : { type: value })}
              aria-current={type === value ? 'page' : undefined}>
              {t(value === 'all' ? 'subtitles.all' : value === 'chat' ? 'subtitles.chat' : 'subtitles.other')}
              {hasArchiveFilters(filters) ? null : <small title={t('subtitles.typeTotal', { count: total })}>
                <span aria-hidden>{total}</span>
                <span className="sr-only">{t('subtitles.typeTotal', { count: total })}</span>
              </small>}
            </Link>;
          })}
        </div>
      </div>
      <ArchiveFilterBar basePath="/subtitles" extraParams={extra} state={filters} spec={FACETS} facets={facets}
        sortLabels={{ new: 'subtitles.sortNew', old: 'subtitles.sortOld' }} />
      {archive.rows.length ? <>
        <ConsoleGrid variant="recent" rows={archive.rows.map((row) => ({ ...serializeStream(row), subtitlePublishedAt: row.publishedAt }))} />
        <CollectionPager mode="pages" ariaLabel={t('search.paginationAria')}
          page={archive.page} lastPage={last} total={archive.total} pageSize={SUBTITLE_PAGE_SIZE}
          pageHref={href} locale={locale} prevLabel={t('pager.prev')} nextLabel={t('pager.next')}
          jumpLabel={t('pager.jump')} jumpAria={t('pager.jumpAria')} jumpGo={t('pager.jumpGo')}
          gapLabel={t('pager.gap')} pageAria={(page) => t('pager.pageAria', { page })}
          rangeLabel={(from, to, total) => t('pager.range', { from, to, total })} />
      </> : <CollectionEmpty message={t('subtitles.empty')}>
        <Link href="/subtitles" prefetch={false}>{t('filter.clearAllShort')}</Link>
      </CollectionEmpty>}
    </section>
  </ConsolePageShell>;
}

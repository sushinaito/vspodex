import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { CollectionPager } from '@/components/collection';
import { readPage } from '@/lib/pagination';
import { listSongsForBrowse } from '@/lib/music/catalog-queries';
import { translate, type TranslationKey } from '@/lib/i18n';
import { getRequestLocale, tFor } from '@/lib/i18n-server';
import { getRouteAlternates } from '@/lib/site-meta';
import { ConsolePageShell } from '@/components/console/page-shell';
import './songs.css';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getRequestLocale();
  return {
    title: translate(locale, 'songs.title'),
    description: translate(locale, 'songs.metaDescription'),
    alternates: getRouteAlternates('/songs'),
  };
}

interface PageProps {
  searchParams: Promise<{ q?: string; p?: string }>;
}

const songTypeLabelKey: Record<string, TranslationKey> = {
  cover: 'songs.typeCover',
  original: 'songs.typeOriginal',
  group_release: 'songs.typeGroupRelease',
};

export default async function SongsPage({ searchParams }: PageProps) {
  const locale = await getRequestLocale();
  const t = tFor(locale);
  const params = await searchParams;
  const page = readPage(params.p);
  const q = params.q?.trim() || null;

  const { rows, pageSize, total } = await listSongsForBrowse({ page, q });
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const pageHref = (n: number) => `/songs?${qs({ q, p: n })}`;
  if (page > totalPages) redirect(pageHref(totalPages));
  const songTypeLabel = (type: string) => {
    const key = songTypeLabelKey[type];
    return key ? t(key) : type;
  };

  return (
    <ConsolePageShell
      crumb={[{ label: t('nav.explore'), href: '/' }, { label: t('songs.title') }]}
      breadcrumbAriaLabel={t('breadcrumb.aria')}
      title={t('songs.title')}
      sub={t('songs.sub', { count: total })}
    >
      <form className="ts-songs-search">
        <input
          type="search"
          name="q"
          placeholder={t('songs.searchPlaceholder')}
          defaultValue={q ?? ''}
          aria-label={t('songs.searchPlaceholder')}
          className="ts-songs-search__input"
        />
        <button type="submit" className="ts-button-primary">
          {t('songs.search')}
        </button>
        {q && (
          <Link href="/songs" className="ts-songs-search__clear">
            {t('common.clear')}
          </Link>
        )}
      </form>

      {rows.length === 0 ? (
        <div className="ts-songs-empty">
          {q ? t('songs.emptySearch', { query: q }) : t('songs.emptyCatalog')}
        </div>
      ) : (
        <ul className="ts-songs-grid">
          {rows.map((s) => (
            <li key={s.id}>
              <Link href={`/songs/${s.id}`} prefetch={false} className="ts-songs-card">
                <div className="ts-songs-card__head">
                  <h2 className="ts-songs-card__title">{s.canonicalTitle}</h2>
                  <span
                    className="ts-songs-card__count"
                    title={t('songs.performanceCount', { count: s.performanceCount })}
                  >
                    <span aria-hidden>×{s.performanceCount}</span>
                    <span className="sr-only">
                      {t('songs.performanceCount', { count: s.performanceCount })}
                    </span>
                  </span>
                </div>
                {s.romanizedTitle && (
                  <p className="ts-songs-card__romanized">{s.romanizedTitle}</p>
                )}
                <div className="ts-songs-card__meta">
                  <span className="ts-songs-card__type">{songTypeLabel(s.songType)}</span>
                  {s.isVspoOriginal && <span className="ts-songs-card__vspo">{t('songs.vspoOriginal')}</span>}
                  {s.releaseYear && <span>· {s.releaseYear}</span>}
                  {!s.isVspoOriginal && s.originalArtist && (
                    <span className="ts-songs-card__artist">· {s.originalArtist}</span>
                  )}
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}

      <CollectionPager
        mode="pages"
        ariaLabel={t('search.paginationAria')}
        page={page}
        lastPage={totalPages}
        pageHref={pageHref}
        pageParam="p"
        total={total}
        pageSize={pageSize}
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
    </ConsolePageShell>
  );
}

function qs(params: { q: string | null; p: number }): string {
  const u = new URLSearchParams();
  if (params.q) u.set('q', params.q);
  if (params.p > 1) u.set('p', String(params.p));
  return u.toString();
}

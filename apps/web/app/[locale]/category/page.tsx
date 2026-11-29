import type { Metadata } from 'next';
import Link from 'next/link';
import { ConsolePageShell } from '@/components/console/page-shell';
import { listCategoryDirectory, type CategoryDirectoryRow } from '@/lib/streams/category-directory';
import { isSearchBusyError } from '@/lib/search/budget-error';
import { translate } from '@/lib/i18n';
import { localeFromParams } from '@/lib/i18n-route';
import { tFor } from '@/lib/i18n-server';
import { getRouteAlternates } from '@/lib/site-meta';
import { CategoryWall } from './_wall';
import './category.css';

/**
 * Category DIRECTORY — the Categories entry in the Explore nav lands here on
 * a portrait wall of every game and stream type (see `<CategoryWall>`).
 *
 * This page used to double as the category browse page: with `?game=` it
 * rendered the live/upcoming rails and the paginated archive of one
 * category behind `<ArchiveFilterBar>`. That half moved to `/streams`,
 * where the category is one facet among the rest, and `/category?game=X`
 * now 308s to `/streams?game=X` from middleware (see `lib/public-paths.ts`)
 * — so this file only ever renders the wall. A bare `/category` is NOT
 * redirected: it is the directory, and the wall's tiles link out through
 * `categoryHref`.
 */

interface Props {
  params: Promise<{ locale: string }>;
}

export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const locale = await localeFromParams(params);
  return {
    title: translate(locale, 'categories.title'),
    description: translate(locale, 'categories.metaDescription'),
    alternates: getRouteAlternates('/category', locale),
  };
}

export default async function CategoryPage({ params }: Props) {
  const locale = await localeFromParams(params);
  const t = tFor(locale);
  let rows: CategoryDirectoryRow[];
  try {
    rows = await listCategoryDirectory();
  } catch (error) {
    // On D1 the request's category admission refused a read: its ceiling was
    // reached part-way (cloudflare/search-budget.ts). The loading shell has
    // already gone out with a 200, so this notice cannot change the status;
    // the Worker keeps the response out of its cache (native-backend.ts).
    if (!isSearchBusyError(error)) throw error;
    return (
      <ConsolePageShell
        crumb={[{ label: t('nav.explore'), href: '/' }, { label: t('categories.title') }]}
        breadcrumbAriaLabel={t('breadcrumb.aria')}
        title={t('categories.title')}
      >
        <div className="ts-catwall-busy" role="status">
          <p className="ts-catwall-busy__title">{t('categories.busyTitle')}</p>
          <p className="ts-catwall-busy__hint">{t('categories.busyHelp')}</p>
          <div className="ts-catwall-busy__links">
            <Link href="/streams" prefetch={false} className="ts-category-empty__link">{t('categories.busyGoStreams')} →</Link>
            <Link href="/channels" prefetch={false} className="ts-category-empty__link">{t('categories.busyGoChannels')} →</Link>
          </div>
        </div>
      </ConsolePageShell>
    );
  }
  const liveCount = rows.reduce((n, r) => n + r.live, 0);
  return (
    <ConsolePageShell
      crumb={[{ label: t('nav.explore'), href: '/' }, { label: t('categories.title') }]}
      breadcrumbAriaLabel={t('breadcrumb.aria')}
      title={t('categories.title')}
      sub={t('categories.sub', { count: rows.length, liveCount })}
    >
      <CategoryWall rows={rows} />
    </ConsolePageShell>
  );
}

import type { Metadata } from 'next';
import { ConsolePageShell } from '@/components/console/page-shell';
import { translate } from '@/lib/i18n';
import { localeFromParams } from '@/lib/i18n-route';
import { tFor } from '@/lib/i18n-server';
import { buildEventsJsonLd } from '@/lib/news/json-ld';
import { getNewsPageData } from '@/lib/news/server';
import {
  SITE_NAME,
  getEntryOpenGraph,
  getRouteAlternates,
  getSocialImagePath,
  siteUrl,
} from '@/lib/site-meta';
import { FeedDesign } from './_design-feed';
import './events.css';

// VSPO news & events, written hourly by the Grok Bot routine through
// /api/news/mcp (docs/automations/vspo-news/). Rendered per request like the
// other TEMP-UNCACHE public pages: the CDN rule in cdn-temp-uncache-headers.mjs
// shares the HTML between visitors for 60 s, and lib/news/server.ts reads the
// news database at most once a minute per isolate. No session/cookie reads.
export const dynamic = 'force-dynamic';

type Props = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const locale = await localeFromParams(params);
  const title = translate(locale, 'news.title');
  const description = translate(locale, 'news.description');
  const alternates = getRouteAlternates('/events', locale);
  const fullTitle = `${title} ｜ ${SITE_NAME}`;
  return {
    title,
    description,
    alternates,
    openGraph: getEntryOpenGraph(locale, { title: fullTitle, description, url: alternates.canonical }),
    twitter: {
      card: 'summary_large_image',
      title: fullTitle,
      description,
      images: [getSocialImagePath(locale)],
    },
  };
}

export default async function EventsPage({ params }: Props) {
  const locale = await localeFromParams(params);
  const t = tFor(locale);
  const { items, roster, links, now } = await getNewsPageData(locale);
  const pageUrl = siteUrl(getRouteAlternates('/events', locale).canonical);
  const jsonLd = buildEventsJsonLd(items, locale, pageUrl);
  return (
    <ConsolePageShell
      className="ts-news-page"
      title={t('news.title')}
      crumb={[{ label: t('nav.explore'), href: '/' }, { label: t('news.title') }]}
      breadcrumbAriaLabel={t('breadcrumb.aria')}
      sub={t('news.description')}
    >
      <FeedDesign items={items} roster={roster} links={links} now={now} locale={locale} t={t} />
      {/* Escape `<` so no title or summary can close the inline script. */}
      {jsonLd ? (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, '\\u003c') }}
        />
      ) : null}
    </ConsolePageShell>
  );
}

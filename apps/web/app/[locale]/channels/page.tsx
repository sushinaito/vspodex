import type { Metadata } from 'next';
import { listAllChannels } from '@/lib/streams/queries';
import { ConsolePageShell } from '@/components/console/page-shell';
import { DEFAULT_LOCALE, parseLocale, translate } from '@/lib/i18n';
import { getEntryOpenGraph, getRouteAlternates, getSocialImagePath, SITE_NAME } from '@/lib/site-meta';
import { ChannelDirectoryGrid } from './_grid';
import { ChannelViewTabs } from './_view-tabs';
import './channels.css';
import { tFor } from '@/lib/i18n-server';

export async function generateMetadata(
  { params }: { params: Promise<{ locale: string }> },
): Promise<Metadata> {
  const locale = parseLocale((await params).locale) ?? DEFAULT_LOCALE;
  const title = translate(locale, 'channels.title');
  const description = translate(locale, 'channels.metaDescription');
  const alternates = getRouteAlternates('/channels', locale);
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

/**
 * Cached per locale and shared by every visitor.
 *
 * This was `force-dynamic`, on the reasoning that live chips are stream-derived
 * and `StreamStatusRefresh` calls `router.refresh()` here, so the route had to
 * re-render per request. That is not what `force-dynamic` bought — it bought
 * `cache-control: no-store`, which meant the CDN served nothing and every
 * visitor's refresh became a database read.
 *
 * Freshness comes from invalidation instead: `listAllChannels` is tagged
 * `list-all-channels`, and the worker POSTs that tag to
 * `app/api/internal/revalidate` whenever a poll tick changes state. A
 * `router.refresh()` between ticks now serves the shared, already-rendered
 * payload rather than re-querying. The revalidate ceiling is a backstop for a
 * missed webhook, not the primary freshness mechanism (see the ISR-write note
 * on app/[locale]/page.tsx for why it is not tighter).
 */
// TEMP-UNCACHE (2026-08-25): serve per-request while the rolling 30-day
// ISR-write quota recovers (~2026-09-20). Revert this commit to re-enable.
export const dynamic = 'force-dynamic';

export default async function ChannelsPage(
  { params }: { params: Promise<{ locale: string }> },
) {
  const locale = parseLocale((await params).locale) ?? DEFAULT_LOCALE;
  const channels = await listAllChannels();
  const t = tFor(locale);
  const liveCount = channels.filter((c) => c.isLive).length;

  // Only what the wall draws. The directory used to ship last-stream
  // timestamps and upcoming counts for every channel; neither is rendered now.
  // `debutDate` is never displayed either — it is the wall's default ordering,
  // so it has to reach the client.
  const rows = channels.map((c) => ({
    id: c.id,
    slug: c.slug,
    displayName: c.displayName,
    avatarUrl: c.avatarUrl,
    accentColor: c.accentColor,
    country: c.country,
    debutDate: c.debutDate,
    isLive: c.isLive,
  }));

  return (
    <ConsolePageShell
      active="channels"
      crumb={[{ label: t('nav.explore'), href: '/' }, { label: t('nav.channels') }]}
      title={t('channels.title')}
      sub={t('channels.sub', { count: channels.length, liveCount })}
      breadcrumbAriaLabel={t('breadcrumb.aria')}
    >
      <ChannelViewTabs
        active="directory"
        ariaLabel={t('channels.viewsAria')}
        directoryLabel={t('channels.tabDirectory')}
        chatLabel={t('channels.tabChatActivity')}
      />
      <ChannelDirectoryGrid rows={rows} />
    </ConsolePageShell>
  );
}

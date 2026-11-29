import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { ConsolePageShell } from '@/components/console/page-shell';
import { DEFAULT_LOCALE, parseLocale, translate } from '@/lib/i18n';
import { tFor } from '@/lib/i18n-server';
import { decodeRouteParam } from '@/lib/route-params';
import { getRouteAlternates } from '@/lib/site-meta';
import { ChannelViewTabs } from '../../_view-tabs';
import { PublicChatActivity } from '../_public-chat-activity';
import '../../channels.css';

interface PageProps {
  params: Promise<{ locale: string; slug?: string[] }>;
}

// This shell has no database read. Keep it out of the ISR store while the
// rolling write quota recovers; next.config gives the identical anonymous
// response a one-hour regional CDN TTL instead.
export const dynamic = 'force-dynamic';

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const locale = parseLocale((await params).locale) ?? DEFAULT_LOCALE;
  return {
    title: translate(locale, 'channels.chatActivityTitle'),
    description: translate(locale, 'channels.chatActivitySub'),
    alternates: getRouteAlternates('/channels/chat'),
  };
}

export default async function ChannelChatActivityPage({ params }: PageProps) {
  const resolved = await params;
  if ((resolved.slug?.length ?? 0) > 1) notFound();

  const locale = parseLocale(resolved.locale) ?? DEFAULT_LOCALE;
  const t = tFor(locale);
  const initialSlug = resolved.slug?.[0]
    ? decodeRouteParam(resolved.slug[0]).trim()
    : null;
  if (initialSlug && initialSlug.length > 128) notFound();

  return (
    <ConsolePageShell
      active="channels"
      crumb={[
        { label: t('nav.explore'), href: '/' },
        { label: t('nav.channels'), href: '/channels' },
        { label: t('channels.tabChatActivity') },
      ]}
      title={t('channels.chatActivityTitle')}
      sub={t('channels.chatActivitySub')}
      breadcrumbAriaLabel={t('breadcrumb.aria')}
    >
      <ChannelViewTabs
        active="chat"
        ariaLabel={t('channels.viewsAria')}
        directoryLabel={t('channels.tabDirectory')}
        chatLabel={t('channels.tabChatActivity')}
      />
      <PublicChatActivity initialSlug={initialSlug} />
    </ConsolePageShell>
  );
}

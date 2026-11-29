import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { CollectionEmpty } from '@/components/collection';
import { ConsolePageShell } from '@/components/console/page-shell';
import { getChannelBySlug } from '@/lib/streams/queries';
import { listChannelPlaylists } from '@/lib/channel-playlists/queries';
import { translate } from '@/lib/i18n';
import { localeFromParams } from '@/lib/i18n-route';
import { tFor } from '@/lib/i18n-server';

/**
 * Prerendered and served from the CDN. See app/[locale]/channels/page.tsx for
 * why `force-static` is declared rather than inferred.
 */
// TEMP-UNCACHE (2026-08-25): serve per-request while the rolling 30-day
// ISR-write quota recovers (~2026-09-20). Revert this commit to re-enable.
export const dynamic = 'force-dynamic';

interface PageProps {
  params: Promise<{ slug: string; locale: string }>;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { slug } = await params;
  const ch = await getChannelBySlug(slug);
  if (!ch) return {};
  const locale = await localeFromParams(params);
  return {
    title: translate(locale, 'channel.playlistsTitle', { name: ch.displayName }),
  };
}

export default async function ChannelPlaylistsPage({ params }: PageProps) {
  const { slug } = await params;
  const ch = await getChannelBySlug(slug);
  if (!ch) notFound();
  const locale = await localeFromParams(params);
  const t = tFor(locale);

  const playlists = await listChannelPlaylists(ch.id);

  // Same shell and breadcrumb trail as the [playlistId] page below it.
  return (
    <ConsolePageShell
      active="channels"
      crumb={[
        { label: t('nav.channels'), href: '/channels' },
        { label: ch.displayName, href: `/channel/${ch.slug}` },
        { label: t('channel.playlists') },
      ]}
      title={`${t('channel.playlistsTitle', { name: ch.displayName })} (${playlists.length})`}
      breadcrumbAriaLabel={t('breadcrumb.aria')}
    >
      {playlists.length === 0 ? (
        <CollectionEmpty message={t('channel.playlistsEmpty')} />
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {playlists.map((p) => (
            <li key={p.id}>
              <Link
                href={`/channel/${slug}/playlists/${p.id}`}
                className="block rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-3 transition-[transform,border-color,box-shadow] duration-200 hover:-translate-y-0.5 hover:border-[var(--ts-accent)] hover:shadow-[var(--ts-shadow-card)]"
                prefetch={false}
              >
                <div className="relative">
                  {p.thumbnailUrl ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={p.thumbnailUrl}
                      alt=""
                      className="aspect-video w-full rounded object-cover"
                      loading="lazy"
                      decoding="async"
                      referrerPolicy="no-referrer"
                    />
                  ) : (
                    <div className="aspect-video w-full rounded bg-[hsl(var(--muted))]" />
                  )}
                  <span className="absolute bottom-1 right-1 rounded bg-black/70 px-1.5 py-0.5 font-mono text-xs text-white">
                    {p.itemCount}
                  </span>
                </div>
                <p className="mt-2 line-clamp-2 font-medium">{p.title}</p>
                {p.description && (
                  <p className="mt-1 line-clamp-2 text-xs text-[hsl(var(--muted-foreground))]">
                    {p.description}
                  </p>
                )}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </ConsolePageShell>
  );
}

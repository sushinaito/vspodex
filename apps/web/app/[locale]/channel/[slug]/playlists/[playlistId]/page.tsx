import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getChannelBySlug } from '@/lib/streams/queries';
import { getPlaylistForChannel } from '@/lib/channel-playlists/queries';
import { CollectionEmpty, CollectionHeader, CollectionPager } from '@/components/collection';
import { ConsolePageShell } from '@/components/console/page-shell';
import { PLAYLIST_FACETS } from '@/lib/streams/archive-filters';
import { getRequestLocale, tFor } from '@/lib/i18n-server';
import { thumbAt } from '@/lib/img';
import { SaveChannelPlaylistButton } from '@/components/channel/save-channel-playlist-button';

export const dynamic = 'force-dynamic';

interface PageProps {
  params: Promise<{ slug: string; playlistId: string }>;
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { slug, playlistId } = await params;
  const ch = await getChannelBySlug(slug);
  if (!ch) return {};
  const playlist = await getPlaylistForChannel(ch.id, playlistId);
  if (!playlist) return {};
  return { title: `${playlist.title} · ${ch.displayName}` };
}

/**
 * One channel playlist, in order.
 *
 * This page used to be the app's only list built outside the design system —
 * hand-written Tailwind utilities against shadcn's `hsl(var(--border))`, with
 * a comment admitting it was trying to match `.ts-card` by eye. It also sat
 * in a bare `<div>` rather than `<ConsolePageShell>`, which meant no sidebar
 * and no bottom bar. It now takes the shared shell and chrome.
 *
 * It declares NO facets (`PLAYLIST_FACETS`). The order here is authored by
 * whoever made the playlist — it is the content, not a viewer preference — so
 * a sort control would destroy what the page is for. Position numbers are the
 * point, which is why this renders an ordered list rather than the card grid.
 */
export default async function PlaylistDetailPage({ params }: PageProps) {
  const { slug, playlistId } = await params;
  const ch = await getChannelBySlug(slug);
  if (!ch) notFound();
  const playlist = await getPlaylistForChannel(ch.id, playlistId);
  if (!playlist) notFound();

  const locale = await getRequestLocale();
  const t = tFor(locale);

  const youtubeUrl = `https://www.youtube.com/playlist?list=${encodeURIComponent(playlist.platformPlaylistId)}`;
  // Items whose YT video matched a row in our `stream` table get an internal
  // watch link + count toward the "Save this playlist" import — the save
  // action drops orphan-only items because they can't be played inside the app.
  const matchedCount = playlist.items.reduce((n, it) => n + (it.streamId ? 1 : 0), 0);

  return (
    <ConsolePageShell
      active="channels"
      crumb={[
        { label: t('nav.channels'), href: '/channels' },
        { label: ch.displayName, href: `/channel/${ch.slug}` },
        { label: t('channel.playlists'), href: `/channel/${slug}/playlists` },
        { label: playlist.title },
      ]}
      title={playlist.title}
      sub={
        <>
          {ch.displayName} · {playlist.itemCount}
          {' · '}
          <a href={youtubeUrl} target="_blank" rel="noopener noreferrer">
            YouTube ↗
          </a>
        </>
      }
      breadcrumbAriaLabel={t('breadcrumb.aria')}
      headerRight={
        <SaveChannelPlaylistButton
          channelPlaylistId={playlist.id}
          matchedCount={matchedCount}
          totalCount={playlist.items.length}
        />
      }
    >
      {playlist.description && <p className="ts-pl-desc">{playlist.description}</p>}

      <CollectionHeader
        title={t('collection.playlistItems')}
        count={playlist.items.length}
        locale={locale}
      />

      {playlist.items.length === 0 ? (
        <CollectionEmpty message={t('channel.playlistEmpty')}>
          <Link href={`/channel/${slug}/playlists`} className="ts-category-empty__link">
            {t('channel.playlistsAll')} →
          </Link>
        </CollectionEmpty>
      ) : (
        <>
          <ol className="ts-coll-olist">
            {playlist.items.map((item) => {
              const thumb = thumbAt(item.thumbnailUrl, 'mq');
              // When the YT video matches a stream we've ingested, send users
              // to our own /watch page so they stay inside Tsubaki. Items
              // without a match still fall back to the YouTube playlist URL.
              const internalHref = item.streamId
                ? `/watch/youtube/${encodeURIComponent(item.platformVideoId)}`
                : null;
              const externalHref = `https://www.youtube.com/watch?v=${encodeURIComponent(item.platformVideoId)}&list=${encodeURIComponent(playlist.platformPlaylistId)}`;
              const body = (
                <>
                  <span className="ts-coll-olist__pos">{item.position + 1}</span>
                  <span className="ts-coll-olist__thumb">
                    {thumb ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={thumb} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" />
                    ) : (
                      <span className="ts-coll-olist__thumb-empty" aria-hidden />
                    )}
                  </span>
                  <span className="ts-coll-olist__body">
                    <span className="ts-coll-olist__title">
                      {item.title ?? item.platformVideoId}
                    </span>
                    {item.streamId && (
                      <span className="ts-coll-olist__badge">
                        {t('collection.playlistTracked')}
                      </span>
                    )}
                  </span>
                </>
              );
              return (
                <li key={`${item.position}-${item.platformVideoId}`}>
                  {internalHref ? (
                    <Link href={internalHref} className="ts-coll-olist__row">
                      {body}
                    </Link>
                  ) : (
                    <a
                      href={externalHref}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="ts-coll-olist__row"
                    >
                      {body}
                    </a>
                  )}
                </li>
              );
            })}
          </ol>
          <CollectionPager
            mode={PLAYLIST_FACETS.pager}
            ariaLabel={t('channel.playlists')}
            noneLabel={t('collection.complete', { count: playlist.items.length })}
          />
        </>
      )}
    </ConsolePageShell>
  );
}

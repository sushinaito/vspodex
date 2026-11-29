import type { Metadata } from 'next';
import { ConsolePageShell } from '@/components/console/page-shell';
import { translate } from '@/lib/i18n';
import { getRequestLocale, tFor } from '@/lib/i18n-server';
import { getRouteAlternates } from '@/lib/site-meta';
import { getSession } from '@/lib/auth/session';
import { listRecentlyPlayed } from '@/lib/listening-history/queries';
import { PlaylistClient } from './_playlist-client';
import { AnonPlaylistClient } from './_anon-playlist-client';
import { redirect } from 'next/navigation';
import { readPage, pageCount } from '@/lib/pagination';
import { listFavoriteClips } from '@/lib/clips/queries';
import { CollectionPager } from '@/components/collection';
import { FavoriteClipsPlaylist } from './_favorite-clips';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getRequestLocale();
  return {
    title: translate(locale, 'playlist.title'),
    description: translate(locale, 'playlist.description'),
    alternates: getRouteAlternates('/playlist'),
  };
}

export const dynamic = 'force-dynamic';

export default async function PlaylistPage({ searchParams }: {
  searchParams: Promise<{ tab?: string; page?: string }>;
}) {
  const locale = await getRequestLocale();
  const t = tFor(locale);

  // Signed-out users get a functional anon view (local music queue + a nudge
  // to log in for cross-device sync) instead of a hard login wall. The
  // signed-in experience is unchanged — we gate strictly on the session here
  // and the client components below never mix.
  //
  // listRecentlyPlayed already returns [] when the table doesn't exist yet, so
  // this is safe to call before the migration is applied.
  const session = await getSession();
  const profile = session?.profile ?? null;
  const params = await searchParams;
  const clipsTab = params.tab === 'clips';
  if (clipsTab && !profile) redirect('/login?next=%2Fplaylist%3Ftab%3Dclips');
  const page = readPage(params.page);
  // Read only the selected system playlist, never hydrate clip metadata globally.
  const favorites = profile && clipsTab ? await listFavoriteClips(profile.id, {}, page) : null;
  const recentlyPlayed = profile && !clipsTab ? await listRecentlyPlayed(profile.id, 20) : [];
  const pageHref = (n: number) => `/playlist?tab=clips${n > 1 ? `&page=${n}` : ''}`;
  if (favorites && page > pageCount(favorites.total, 24)) redirect(pageHref(pageCount(favorites.total, 24)));

  return (
    <ConsolePageShell
      active="playlist"
      crumb={[{ label: t('nav.personal') }, { label: t('playlist.title') }]}
      title={t('playlist.title')}
      sub={t('playlist.description')}
      breadcrumbAriaLabel={t('breadcrumb.aria')}
    >
      {profile ? (
        <PlaylistClient recentlyPlayed={recentlyPlayed} clipPlaylist={favorites && <>
          <FavoriteClipsPlaylist clips={favorites.clips} total={favorites.total} page={page} />
          <CollectionPager mode="pages" ariaLabel={t('clips.pagination')} page={page}
            lastPage={pageCount(favorites.total, 24)} total={favorites.total} pageSize={24}
            pageHref={pageHref} locale={locale} prevLabel={t('pager.prev')} nextLabel={t('pager.next')}
            jumpLabel={t('pager.jump')} jumpAria={t('pager.jumpAria')} jumpGo={t('pager.jumpGo')}
            gapLabel={t('pager.gap')} pageAria={(n) => t('pager.pageAria', { page: n })}
            rangeLabel={(from, to, total) => t('pager.range', { from, to, total })} />
        </>} />
      ) : (
        <AnonPlaylistClient />
      )}
    </ConsolePageShell>
  );
}

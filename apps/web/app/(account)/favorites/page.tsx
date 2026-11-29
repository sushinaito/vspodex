import type { Metadata } from 'next';
import Link from 'next/link';
import { getSession } from '@/lib/auth/session';
import { listUserFavorites } from '@/lib/favorites/queries';
import { listFavoriteChatActivity } from '@/lib/favorites/chat-activity-queries';
import { serializeChatActivityLog } from '@/lib/chat/activity-shared';
import { listStreamsForChannels } from '@/lib/streams/queries';
import { getStreamCollaboratorBriefs } from '@/lib/collaborators/queries';
import { FavoritesList } from './_list';
import { AnonFavoritesClient } from './_anon-favorites-client';
import { FavoriteChatActivity } from './_chat-activity';
import { ArchiveFilterBar } from '@/components/archive-filter-bar';
import { CollectionEmpty, CollectionHeader } from '@/components/collection';
import { ConsolePageShell } from '@/components/console/page-shell';
import { FAVORITES_FACETS, parseArchiveFilters } from '@/lib/streams/archive-filters';
import { GAME_FILTERS } from '@/lib/streams/game-filters';
import { ConsoleGrid } from '@/components/console/grid';
import { StatStrip } from '@/components/console/stat-strip';
import { serializeStream } from '@/components/console/types';
import { translate } from '@/lib/i18n';
import { getRequestLocale, tFor } from '@/lib/i18n-server';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getRequestLocale();
  return { title: translate(locale, 'favorites.title') };
}

interface Props {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * The follow dashboard — three buckets (live / upcoming / recently ended)
 * rather than one list.
 *
 * That shape is why it takes the FEED facets and not the archive ones: time,
 * length, markers and sort have no single meaning applied across three
 * buckets at once ("sort by longest" — of which?). `member` does have one, so
 * it is here: it narrows every bucket the same way.
 */
export default async function FavoritesPage({ searchParams }: Props) {
  const sp = await searchParams;
  const session = await getSession();
  const locale = await getRequestLocale(session);
  const t = tFor(locale);

  if (!session?.profile) {
    return (
      <ConsolePageShell
        active="following"
        crumb={[{ label: t('nav.personal') }, { label: t('favorites.title') }]}
        title={t('favorites.title')}
        sub={t('favorites.anonSub')}
        breadcrumbAriaLabel={t('breadcrumb.aria')}
      >
        <AnonFavoritesClient />
      </ConsolePageShell>
    );
  }


  const filters = parseArchiveFilters(sp, FAVORITES_FACETS);

  const favorites = await listUserFavorites(session.profile.id);
  const allChannelIds = favorites.map((f) => f.channelId);
  // `member` narrows which followed channels the buckets draw from. The chat
  // activity rail deliberately keeps the full set — it is a standing monitor
  // of everyone you follow, not a view of the current filter.
  const channelIds =
    filters.members.length > 0
      ? favorites.filter((f) => filters.members.includes(f.channel.slug)).map((f) => f.channelId)
      : allChannelIds;
  const feedOpts = {
    branchFilter: filters.branch ?? undefined,
    gameFilter: filters.game ?? undefined,
    platformFilter: filters.platform ?? undefined,
  };
  const [buckets, chatActivity] = await Promise.all([
    listStreamsForChannels(channelIds, feedOpts),
    listFavoriteChatActivity(allChannelIds),
  ]);

  // Attach collab briefs across all three buckets in one lookup so every
  // card renders the "Collab +N" pill + hover popover consistently with the
  // home / channel feeds.
  const allStreams = [...buckets.live, ...buckets.upcoming, ...buckets.recent];
  const collabBriefs =
    allStreams.length > 0
      ? await getStreamCollaboratorBriefs(allStreams.map((s) => s.id))
      : new Map<string, never[]>();
  const withCollabs = (s: Parameters<typeof serializeStream>[0]) => {
    const briefs = collabBriefs.get(s.id) ?? [];
    return { ...serializeStream(s), collabCount: briefs.length, collabBriefs: briefs };
  };
  const liveRows = buckets.live.map(withCollabs);
  const upcomingRows = buckets.upcoming.map(withCollabs);
  const recentRows = buckets.recent.map(withCollabs);
  const liveChannelIds = liveRows.map((s) => s.channel.id);
  const [emptyPrefix, emptySuffix = ''] = t('favorites.empty', { link: '__LINK__' }).split('__LINK__');

  return (
      <ConsolePageShell
        active="following"
        crumb={[{ label: t('nav.personal') }, { label: t('favorites.title') }]}
        title={t('favorites.title')}
        sub={t('favorites.sub', { count: favorites.length, liveCount: liveRows.length, upcomingCount: upcomingRows.length })}
        breadcrumbAriaLabel={t('breadcrumb.aria')}
      >
        <StatStrip
          stats={[
            { label: t('favorites.statFollowing'), value: favorites.length },
            { label: t('favorites.sectionLive'), value: liveRows.length, pulse: liveRows.length > 0 },
            { label: t('favorites.sectionUpcoming'), value: upcomingRows.length },
            { label: t('favorites.sectionRecent'), value: recentRows.length },
          ]}
        />

        {favorites.length > 0 && (
          <ArchiveFilterBar
            basePath="/favorites"
            state={filters}
            spec={FAVORITES_FACETS}
            facets={{
              games: GAME_FILTERS.map((g) => ({ value: g.slug, label: g.label })),
              members: favorites.map((f) => ({
                slug: f.channel.slug,
                displayName: f.channel.displayName,
                avatarUrl: f.channel.avatarUrl,
                country: null,
                count: 0,
              })),
              membersCounted: false,
            }}
          />
        )}

        {favorites.length === 0 ? (
          <CollectionEmpty
            message={
              <>
                {emptyPrefix}
                <Link href="/channels" className="ts-link" style={{ marginInline: '0.4rem' }}>
                  {t('favorites.channelDirectory')}
                </Link>
                {emptySuffix}
              </>
            }
          />
        ) : (
          <FavoritesList initial={favorites} liveChannelIds={liveChannelIds} />
        )}

        {liveRows.length > 0 && (
          <>
            <CollectionHeader
              title={t('favorites.sectionLive')}
              count={liveRows.length}
              live
              locale={locale}
            />
            <ConsoleGrid variant="live" rows={liveRows} />
          </>
        )}

        {upcomingRows.length > 0 && (
          <>
            <CollectionHeader
              title={t('favorites.sectionUpcoming')}
              count={upcomingRows.length}
              locale={locale}
              action={
                <Link href="/streams/upcoming" className="ts-section-link">
                  {t('home.seeAllUpcoming')} →
                </Link>
              }
            />
            <ConsoleGrid variant="upcoming" rows={upcomingRows} />
          </>
        )}

        {recentRows.length > 0 && (
          <>
            <CollectionHeader
              title={t('favorites.sectionRecent')}
              count={recentRows.length}
              locale={locale}
            />
            <ConsoleGrid variant="recent" rows={recentRows} />
          </>
        )}

        {chatActivity.channels.length > 0 && (
          <>
            <CollectionHeader
              title={t('favorites.sectionChatActivity')}
              action={<span className="ts-section-link">{t('favorites.chatActivitySub')}</span>}
            />
            <FavoriteChatActivity
              channels={chatActivity.channels}
              initialLog={
                chatActivity.initialLog
                  ? serializeChatActivityLog(chatActivity.initialLog)
                  : null
              }
              favorites={favorites}
            />
          </>
        )}
      </ConsolePageShell>
  );
}

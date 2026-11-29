/** Public cache contracts stay outside explicit backend selection. */
import { cachedQuery } from '@/lib/cached-query';
import { getStreamReadStore } from '@/lib/streams/read-store';
import type * as Source from './postgres-read-store';
import { skipBuildTimeQuery } from '@/lib/db/build-time';
import type { StreamCardRow } from './card-projection';
export { HOME_FEED_LIMITS, HOME_FEED_HORIZON_HOURS, archiveFacetCounts, buildArchiveFilterConditions } from './postgres-read-store';
export type { HomeFeedSnapshot, ExternalStreamWatchData } from './postgres-read-store';
export const listHomeFeedSnapshot: typeof Source.listHomeFeedSnapshot = cachedQuery((...args: Parameters<typeof Source.listHomeFeedSnapshot>) => getStreamReadStore().listHomeFeedSnapshot(...args), ['home-feed-snapshot'], { revalidate: 30, tags: ['streams'] });
export const listLiveStreams: typeof Source.listLiveStreams = cachedQuery((...args: Parameters<typeof Source.listLiveStreams>) => getStreamReadStore().listLiveStreams(...args), ['list-live-streams'], { revalidate: 15, tags: ['streams'] });
export const listUpcomingStreams: typeof Source.listUpcomingStreams = cachedQuery((...args: Parameters<typeof Source.listUpcomingStreams>) => getStreamReadStore().listUpcomingStreams(...args), ['list-upcoming-streams'], { revalidate: 30, tags: ['streams'] });
export const listRecentStreams: typeof Source.listRecentStreams = cachedQuery((...args: Parameters<typeof Source.listRecentStreams>) => getStreamReadStore().listRecentStreams(...args), ['list-recent-streams'], { revalidate: 30, tags: ['streams'] });
export const countFeedStreams: typeof Source.countFeedStreams = cachedQuery((...args: Parameters<typeof Source.countFeedStreams>) => getStreamReadStore().countFeedStreams(...args), ['count-feed-streams'], { revalidate: 30, tags: ['streams'] });
export const getPollFreshness: typeof Source.getPollFreshness = cachedQuery((...args: Parameters<typeof Source.getPollFreshness>) => getStreamReadStore().getPollFreshness(...args), ['poll-freshness'], { revalidate: 30, tags: ['poll-freshness'] });
export const getStreamByPlatformId: typeof Source.getStreamByPlatformId = cachedQuery((...args: Parameters<typeof Source.getStreamByPlatformId>) => getStreamReadStore().getStreamByPlatformId(...args), ['get-stream-by-platform-id'], { revalidate: 15, tags: ['streams'] });
const listAllChannelsCached: typeof Source.listAllChannelsCached = cachedQuery((...args: Parameters<typeof Source.listAllChannelsCached>) => getStreamReadStore().listAllChannelsCached(...args), ['list-all-channels', 'stream-rollup-v4-branch'], { revalidate: 30, tags: ['list-all-channels', 'streams'] });
export const listChannelStreams: typeof Source.listChannelStreams = cachedQuery((...args: Parameters<typeof Source.listChannelStreams>) => getStreamReadStore().listChannelStreams(...args), ['list-channel-streams'], { revalidate: 30, tags: ['streams'] });
export const listArchiveStreams: typeof Source.listArchiveStreams = cachedQuery((...args: Parameters<typeof Source.listArchiveStreams>) => getStreamReadStore().listArchiveStreams(...args), ['list-archive-streams'], { revalidate: 60, tags: ['streams'] });
export const getArchiveTotal: typeof Source.getArchiveTotal = cachedQuery((...args: Parameters<typeof Source.getArchiveTotal>) => getStreamReadStore().getArchiveTotal(...args), ['get-archive-total'], { revalidate: 60, tags: ['streams'] });
export const getArchiveFacetCounts: typeof Source.getArchiveFacetCounts = cachedQuery((...args: Parameters<typeof Source.getArchiveFacetCounts>) => getStreamReadStore().getArchiveFacetCounts(...args), ['get-archive-facet-counts'], { revalidate: 300 });
export const getArchiveDropCounts: typeof Source.getArchiveDropCounts = cachedQuery((...args: Parameters<typeof Source.getArchiveDropCounts>) => getStreamReadStore().getArchiveDropCounts(...args), ['get-archive-drop-counts'], { revalidate: 60, tags: ['streams'] });
export const listArchiveGameOptions: typeof Source.listArchiveGameOptions = cachedQuery((...args: Parameters<typeof Source.listArchiveGameOptions>) => getStreamReadStore().listArchiveGameOptions(...args), ['list-archive-game-options'], { revalidate: 300 });
export const listSyndicationStreams: typeof Source.listSyndicationStreams = cachedQuery((...args: Parameters<typeof Source.listSyndicationStreams>) => getStreamReadStore().listSyndicationStreams(...args), ['list-syndication-streams-v2'], { revalidate: 300, tags: ['streams'] });
export const listChannelUpcomingStreamsForCalendar: typeof Source.listChannelUpcomingStreamsForCalendar = cachedQuery((...args: Parameters<typeof Source.listChannelUpcomingStreamsForCalendar>) => getStreamReadStore().listChannelUpcomingStreamsForCalendar(...args), ['list-channel-upcoming-streams-for-calendar'], { revalidate: 3600, tags: ['streams'] });
export const listRecentlyUpdatedStreams: typeof Source.listRecentlyUpdatedStreams = cachedQuery((...args: Parameters<typeof Source.listRecentlyUpdatedStreams>) => getStreamReadStore().listRecentlyUpdatedStreams(...args), ['list-recently-updated-streams'], { revalidate: 300, tags: ['streams'] });
export const getExternalStreamByPlatformId: typeof Source.getExternalStreamByPlatformId = (...args) => getStreamReadStore().getExternalStreamByPlatformId(...args);
export const getChannelBySlug: typeof Source.getChannelBySlug = (...args) => getStreamReadStore().getChannelBySlug(...args);
export const listChannelPlatformLinks: typeof Source.listChannelPlatformLinks = (...args) => getStreamReadStore().listChannelPlatformLinks(...args);
export function listAllChannels(): ReturnType<typeof Source.listAllChannels> { return listAllChannelsCached(Math.floor(Date.now() / 30000)); }
export async function listStreamsForChannels(channelIds: string[], opts: {
    upcomingHours?: number;
    recentHours?: number;
} & Pick<NonNullable<Parameters<typeof Source.listLiveStreams>[0]>, 'branchFilter' | 'gameFilter' | 'platformFilter'> = {}): Promise<{
    live: StreamCardRow[];
    upcoming: StreamCardRow[];
    recent: StreamCardRow[];
}> {
    if (skipBuildTimeQuery() || channelIds.length === 0) {
        return { live: [], upcoming: [], recent: [] };
    }
    // The follow dashboard's filter bar narrows all three buckets identically —
    // that is exactly why it only offers facets which mean the same thing in
    // each of them.
    const shared = {
        channelIdsFilter: channelIds,
        branchFilter: opts.branchFilter,
        gameFilter: opts.gameFilter,
        platformFilter: opts.platformFilter,
    };
    const [live, upcoming, recent] = await Promise.all([
        listLiveStreams({ limit: 60, ...shared }),
        listUpcomingStreams({ limit: 60, withinHours: opts.upcomingHours ?? 12, ...shared }),
        listRecentStreams({ limit: 60, withinHours: opts.recentHours ?? 24, ...shared }),
    ]);
    return { live, upcoming, recent };
}

/**
 * Refresh streamer-curated YouTube playlists.
 *
 * For each active+approved YouTube channel, enumerate the public playlists
 * the streamer has created (playlists.list?channelId=…) and snapshot their
 * items into channel_playlist + channel_playlist_item. The channel page tab
 * reads straight from these tables — visitors never hit the YouTube API.
 *
 * Playlists that disappear from the public listing between refreshes are
 * marked is_hidden=true (deleted, set to private, or unlisted). The row is
 * preserved so any user that bookmarked an item-deep link still resolves.
 *
 * Quota cost: 1 unit per playlists.list page (50 playlists) + 1 unit per
 * playlistItems.list page (50 items) per playlist. Typical channel: ~10
 * playlists × ~30 items = ~11 units. Full roster (~50 channels) ≈ 550 units;
 * <1% of the 60k daily ceiling. The job bails entirely when the existing
 * poll-loop quota throttle reports any non-normal state — it's the lowest
 * priority work in the suite and shouldn't compete with live-stream polling.
 *
 * Tunables (env):
 *   PLAYLIST_REFRESH_MAX_ITEMS    — items walked per playlist (default 200)
 *   PLAYLIST_REFRESH_CHANNEL_SLUG — restrict to a single channel slug
 */
import { db } from '../lib/db';
import { log } from '../lib/log';
import { reconcilePlaylistItems } from '../lib/playlist-reconcile';
import { getQuotaSnapshot } from '../lib/quota';
import { assertChannelPlaylistStore, type ChannelPlaylistStore } from '../lib/channel-playlist-store';
import {
  channel,
  channelPlatformLink,
  channelPlaylist,
  stream,
  eq,
  and,
  inArray,
  notInArray,
  withQueryDeadline,
} from '@tsukimi/db';
import {
  youtubeAdapter,
  PlatformError,
  type YouTubePlaylistSnapshot,
} from '@tsukimi/platform';

const MAX_ITEMS_PER_PLAYLIST = parseInt(
  process.env.PLAYLIST_REFRESH_MAX_ITEMS ?? '200',
  10,
);

/**
 * Wall-clock ceiling for one channel. The fattest channel on the roster
 * (~57 playlists) takes ~2 min, so 5 is generous headroom.
 *
 * Without it a single wedged channel silently consumed the entire job: on
 * 2026-07-30 the run went quiet mid-channel at 10:51:46 and emitted nothing at
 * all until GitHub killed it at the 45-minute `timeout-minutes`, leaving 15 of
 * 33 channels unrefreshed and no log line saying which one stalled. Neither
 * the HTTP deadline in the adapter nor postgres.js covers this — the adapter
 * only bounds a single request, and a wedged query on the pooler has no
 * statement timeout at all.
 */
const PER_CHANNEL_TIMEOUT_MS = parseInt(
  process.env.PLAYLIST_REFRESH_CHANNEL_TIMEOUT_MS ?? String(5 * 60_000),
  10,
);

export async function runRefreshChannelPlaylists({ signal, store }: { signal: AbortSignal; store?: ChannelPlaylistStore }) {
  if (signal.aborted) return;
  if (store !== undefined) assertChannelPlaylistStore(store);
  const dbi = store ? undefined : db();
  const onlySlug = process.env.PLAYLIST_REFRESH_CHANNEL_SLUG ?? null;

  // Lowest-priority job: any throttle pressure means we yield to live-stream polling.
  const quota = store ? await store.quotaSnapshot() : await getQuotaSnapshot();
  if (quota.mode !== 'normal') {
    log.warn('refresh-channel-playlists: quota throttle active, skipping', {
      mode: quota.mode,
      used: quota.unitsUsed,
      limit: quota.limit,
    });
    return;
  }

  const rows = store ? await store.targets(onlySlug, signal) : await dbi!
    .select({
      channelId: channelPlatformLink.channelId,
      platformChannelId: channelPlatformLink.platformChannelId,
      slug: channel.slug,
      displayName: channel.displayName,
    })
    .from(channelPlatformLink)
    .innerJoin(channel, eq(channel.id, channelPlatformLink.channelId))
    .where(
      and(
        eq(channelPlatformLink.platform, 'youtube'),
        eq(channel.isActive, true),
        eq(channel.reviewStatus, 'approved'),
      ),
    );

  const targets = onlySlug ? rows.filter((r) => r.slug === onlySlug) : rows;
  if (targets.length === 0) {
    log.warn('refresh-channel-playlists: no channels matched', { onlySlug });
    return;
  }

  log.info('refresh-channel-playlists: starting', {
    channels: targets.length,
    maxItems: MAX_ITEMS_PER_PLAYLIST,
    onlySlug: onlySlug ?? '(all)',
  });

  let playlistsTotal = 0;
  let itemsTotal = 0;
  let hiddenTotal = 0;
  let failed = 0;

  for (const row of targets) {
    if (signal.aborted) {
      log.warn('refresh-channel-playlists: aborted');
      break;
    }
    try {
      const result = await withChannelDeadline(row.slug, signal, (channelSignal, deadlineMs) =>
        refreshOneChannel(dbi, row, { signal: channelSignal, store, deadlineMs }),
      );
      playlistsTotal += result.playlistsSeen;
      itemsTotal += result.itemsWritten;
      hiddenTotal += result.hidden;
      log.info('refresh-channel-playlists: ok', {
        slug: row.slug,
        playlists: result.playlistsSeen,
        items: result.itemsWritten,
        hidden: result.hidden,
      });
    } catch (err) {
      failed += 1;
      if (err instanceof PlatformError && err.code === 'quota_exceeded') {
        log.error('refresh-channel-playlists: quota exceeded — stopping', err, {
          slug: row.slug,
        });
        break;
      }
      log.error('refresh-channel-playlists: channel failed', err, { slug: row.slug });
    }
  }

  log.info('refresh-channel-playlists: done', {
    channels: targets.length,
    playlists: playlistsTotal,
    items: itemsTotal,
    hidden: hiddenTotal,
    failed,
  });
}

/** One owner cancels both HTTP and the patched database driver; a timed-out
 * continuation cannot keep writing after the next channel starts.
 */
async function withChannelDeadline<T>(slug: string, outer: AbortSignal, fn: (signal: AbortSignal, deadlineMs: number) => Promise<T>): Promise<T> {
  const deadlineMs = Date.now() + PER_CHANNEL_TIMEOUT_MS;
  return withQueryDeadline(PER_CHANNEL_TIMEOUT_MS, signal => fn(signal, deadlineMs), {
    signal: outer,
    error: () => new Error(`refresh-channel-playlists: ${slug} exceeded ${PER_CHANNEL_TIMEOUT_MS}ms`),
  });
}

export async function refreshOneChannel(
  dbi: ReturnType<typeof db> | undefined,
  target: { channelId: string; platformChannelId: string; slug: string },
  opts: { signal: AbortSignal; store?: ChannelPlaylistStore; deadlineMs?: number },
): Promise<{ playlistsSeen: number; itemsWritten: number; hidden: number }> {
  const store = opts.store;
  if (store !== undefined) assertChannelPlaylistStore(store);
  if (!store && !dbi) throw new Error('A playlist database is required');
  const checkDeadline = () => {
    opts.signal.throwIfAborted();
    // A response can settle before the timer callback runs after a suspended
    // event loop. Recheck wall time before starting any later SQL or HTTP.
    if (opts.deadlineMs !== undefined && Date.now() >= opts.deadlineMs) {
      throw new Error('Channel playlist deadline exceeded');
    }
  };
  checkDeadline();
  const list = await youtubeAdapter.fetchChannelPlaylists(target.platformChannelId, {
    signal: opts.signal,
  });
  checkDeadline();

  // Upsert playlist metadata. ON CONFLICT clears is_hidden so a previously
  // hidden-then-republished playlist resurfaces automatically.
  for (const p of list) {
    checkDeadline();
    if (store) {
      await store.metadata(target.channelId, p, opts.signal);
      continue;
    }
    await dbi!
      .insert(channelPlaylist)
      .values({
        channelId: target.channelId,
        platform: 'youtube',
        platformPlaylistId: p.playlistId,
        title: p.title,
        description: p.description,
        thumbnailUrl: p.thumbnailUrl,
        itemCount: p.itemCount,
        isHidden: false,
        refreshedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [channelPlaylist.platform, channelPlaylist.platformPlaylistId],
        set: {
          title: p.title,
          description: p.description,
          thumbnailUrl: p.thumbnailUrl,
          itemCount: p.itemCount,
          isHidden: false,
          refreshedAt: new Date(),
          channelId: target.channelId,
        },
      });
  }

  // Hide playlists that vanished from the public listing — deleted or set to
  // private. We keep the row so any bookmarked link still resolves; the UI
  // just stops surfacing it.
  checkDeadline();
  let hiddenCount = 0;
  const baseCond = and(
    eq(channelPlaylist.channelId, target.channelId),
    eq(channelPlaylist.platform, 'youtube'),
    eq(channelPlaylist.isHidden, false),
  );
  const hiddenRows = store ? [] :
    list.length > 0
      ? await dbi!
          .update(channelPlaylist)
          .set({ isHidden: true })
          .where(
            and(
              baseCond,
              notInArray(
                channelPlaylist.platformPlaylistId,
                list.map((p) => p.playlistId),
              ),
            ),
          )
          .returning({ id: channelPlaylist.id })
      : await dbi!
          .update(channelPlaylist)
          .set({ isHidden: true })
          .where(baseCond)
          .returning({ id: channelPlaylist.id });
  hiddenCount = store ? await store.hideMissing(target.channelId, list.map(p => p.playlistId), opts.signal) : hiddenRows.length;

  // Walk items for each playlist.
  let itemsWritten = 0;
  for (const p of list) {
    if (opts.signal.aborted) break;
    checkDeadline();
    let snap: YouTubePlaylistSnapshot;
    try {
      snap = await youtubeAdapter.fetchPlaylist(p.playlistId, {
        maxVideos: MAX_ITEMS_PER_PLAYLIST,
        signal: opts.signal,
      });
    } catch (err) {
      // 'not_found' — went private between the list call and the items call.
      // 'bad_request' — the stored id is malformed and YouTube 400s on it
      // forever (yano-kuromu carried `PLaKkH716Qz40`, a 13-char id among 34-
      // char siblings). Both are permanent for this row, and both used to be
      // grounds for rethrowing, which abandoned every *later* playlist on the
      // channel — the malformed id sorted first, so that channel's items had
      // not refreshed since the row appeared on 2026-07-21.
      if (
        err instanceof PlatformError &&
        (err.code === 'not_found' || err.code === 'bad_request')
      ) {
        checkDeadline();
        if (store) await store.hide(p.playlistId, opts.signal);
        else await dbi!
          .update(channelPlaylist)
          .set({ isHidden: true })
          .where(
            and(
              eq(channelPlaylist.platform, 'youtube'),
              eq(channelPlaylist.platformPlaylistId, p.playlistId),
            ),
          );
        hiddenCount += 1;
        log.warn('refresh-channel-playlists: retired playlist', {
          slug: target.slug,
          playlistId: p.playlistId,
          code: err.code,
        });
        continue;
      }
      throw err;
    }

    checkDeadline();
    const playlistRow = store ? [] : await dbi!
      .select({ id: channelPlaylist.id })
      .from(channelPlaylist)
      .where(
        and(
          eq(channelPlaylist.platform, 'youtube'),
          eq(channelPlaylist.platformPlaylistId, p.playlistId),
        ),
      )
      .limit(1);
    const playlistId = store ? await store.findId(p.playlistId, opts.signal) : playlistRow[0]?.id;
    checkDeadline();
    if (!playlistId) continue;

    // Resolve stream FKs in one round-trip so we can do a single bulk insert.
    const videoIds = snap.videos.map((v) => v.videoId);
    const streamRows =
      store ? await store.streams(videoIds, opts.signal) : videoIds.length > 0
        ? await dbi!
            .select({ id: stream.id, vid: stream.platformVideoId })
            .from(stream)
            .where(
              and(
                eq(stream.platform, 'youtube'),
                inArray(stream.platformVideoId, videoIds),
              ),
            )
        : [];
    checkDeadline();
    const streamMap = new Map(streamRows.map((s) => [s.vid, s.id]));

    const items = snap.videos.map((v) => ({
      playlistId, position: v.position, platformVideoId: v.videoId, title: v.title,
      thumbnailUrl: v.thumbnailUrl, streamId: streamMap.get(v.videoId) ?? null,
    }));
    const reconciled = store
      ? await store.reconcile(playlistId, items, opts.signal, opts.deadlineMs)
      : await reconcilePlaylistItems(dbi!, playlistId, items, opts.signal);
    log.debug('refresh-channel-playlists: reconciled', {
      playlistId, snapshotItems: snap.videos.length, ...reconciled,
    });
    itemsWritten += snap.videos.length;
  }

  return { playlistsSeen: list.length, itemsWritten, hidden: hiddenCount };
}

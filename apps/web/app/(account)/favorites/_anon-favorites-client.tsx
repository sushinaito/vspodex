'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { useFavorites } from '@/components/auth/favorites-provider';
import { useI18n } from '@/components/i18n-provider';
import { Icon, LiveDot } from '@/components/console/icon';
import { paletteFor } from '@/components/console/palette';
import { avatarAt, thumbAt } from '@/lib/img';
import { formatViewerCount } from '@/lib/utils';
import './favorites-anon.css';

interface IndexChannel {
  id: string;
  slug: string;
  displayName: string;
  avatarUrl: string | null;
  primaryPlatform: string;
}

interface LiveSlot {
  id: string;
  platform: 'youtube' | 'twitch';
  platformVideoId: string;
  title: string;
  thumbnailUrl: string | null;
  concurrentViewers: number | null;
  channel: {
    id: string;
    slug: string;
    displayName: string;
    avatarUrl: string | null;
  };
}

/**
 * `/api/streams/live` returns at most this many live streams, most-watched
 * first (`limit` in app/api/streams/live/route.ts, `LIMIT 24` in the D1
 * `liveSlots()` read). A shorter list is every live stream; a full one can
 * leave out followed channels that are live.
 */
const LIVE_LIST_LIMIT = 24;

/**
 * Signed-out /favorites surface mirroring `_anon-playlist-client.tsx`.
 *
 * Reads local follows from `FavoritesProvider` (`localStorage` key
 * `ts-anon-follows`). Makes ZERO API calls when the visitor has not followed
 * anyone yet; when at least one channel is followed, performs a single one-shot
 * fetch of `/api/channels/index` and `/api/streams/live`. On Workers their
 * `s-maxage` is not honoured, so today each fetch reaches the origin (one D1
 * read each); they share the Worker response cache (300s / 30s) only once
 * PR #1670 adds policies for them to `cloudflare/response-cache.mjs`.
 *
 * Live state is shown only where that list proves it. When the list is full
 * or could not be read, a channel missing from it may still be live, so the
 * page says live status may be incomplete instead of implying it is offline.
 */
export function AnonFavoritesClient() {
  const { t, locale } = useI18n();
  const { favoriteIds, ready, setFavorited } = useFavorites();
  const [channels, setChannels] = useState<IndexChannel[]>([]);
  const [liveStreams, setLiveStreams] = useState<LiveSlot[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [liveComplete, setLiveComplete] = useState(false);

  const hasFollows = favoriteIds.size > 0;

  // `loaded` latches only after a response that was not cancelled is applied,
  // so a load aborted mid-flight (the last follow removed in another tab)
  // runs again when the visitor follows someone.
  useEffect(() => {
    if (!ready || !hasFollows || loaded) return;
    const controller = new AbortController();
    Promise.all([
      fetch('/api/channels/index', { signal: controller.signal })
        .then((r) => (r.ok ? (r.json() as Promise<{ channels?: IndexChannel[] }>) : null))
        .catch(() => null),
      fetch('/api/streams/live', { signal: controller.signal })
        .then((r) => (r.ok ? (r.json() as Promise<{ items?: LiveSlot[] }>) : null))
        .catch(() => null),
    ]).then(([chJson, liveJson]) => {
      if (controller.signal.aborted) return;
      if (Array.isArray(chJson?.channels)) setChannels(chJson.channels);
      const live = Array.isArray(liveJson?.items) ? liveJson.items : null;
      setLiveStreams(live ?? []);
      setLiveComplete(live !== null && live.length < LIVE_LIST_LIMIT);
      setLoaded(true);
    });
    return () => controller.abort();
  }, [ready, hasFollows, loaded]);

  const followedChannels = useMemo(
    () => channels.filter((c) => favoriteIds.has(c.id)),
    [channels, favoriteIds],
  );

  const followedLive = useMemo(
    () => liveStreams.filter((s) => favoriteIds.has(s.channel.id)),
    [liveStreams, favoriteIds],
  );

  const liveChannelIds = useMemo(
    () => new Set(followedLive.map((s) => s.channel.id)),
    [followedLive],
  );

  if (!ready || (hasFollows && !loaded)) {
    return (
      <div className="ts-fav-anon" aria-busy="true">
        <SyncBanner />
        <div className="ts-fav-anon__skeleton" />
      </div>
    );
  }

  if (!hasFollows) {
    return (
      <div className="ts-fav-anon">
        <SyncBanner />
        <div className="ts-fav-anon__empty">
          <Icon name="star" size={22} />
          <h2>{t('favorites.anonEmptyTitle')}</h2>
          <p>{t('favorites.anonEmptyBody')}</p>
          <Link href="/channels" prefetch={false} className="ts-btn ts-btn--primary">
            {t('favorites.channelDirectory')}
            <Icon name="chevR" size={11} />
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="ts-fav-anon">
      <SyncBanner />

      {followedChannels.length > 0 && (
        <section>
          <h2 className="ts-fav-anon__section-head">
            <span>{t('favorites.statFollowing')}</span>
            <span className="ts-fav-anon__count">{followedChannels.length}</span>
          </h2>
          <div className="ts-fol-channels" role="list">
            {followedChannels.map((ch) => {
              const accent = paletteFor(ch.id);
              const isLive = liveChannelIds.has(ch.id);
              const avatar = avatarAt(ch.avatarUrl, 80);
              return (
                <div
                  key={ch.id}
                  role="listitem"
                  className={`ts-fol-channel${isLive ? ' is-live' : ''}`}
                  style={{ ['--row-accent' as string]: accent.cssVar }}
                >
                  {avatar ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={avatar}
                      alt=""
                      className="ts-fol-channel__avatar"
                      loading="lazy"
                      decoding="async"
                      referrerPolicy="no-referrer"
                    />
                  ) : (
                    <span className="ts-fol-channel__avatar-fallback" aria-hidden>
                      {ch.displayName.slice(0, 1)}
                    </span>
                  )}
                  <Link
                    href={`/channel/${ch.slug}`}
                    prefetch={false}
                    className="ts-fol-channel__info"
                  >
                    <div className="ts-fol-channel__name">{ch.displayName}</div>
                    <div className="ts-fol-channel__status">
                      {isLive ? (
                        <>
                          <LiveDot size={5} /> {t('nav.liveShort')}
                        </>
                      ) : (
                        <span>{ch.primaryPlatform}</span>
                      )}
                    </div>
                  </Link>
                  <button
                    type="button"
                    className="ts-fol-channel__remove"
                    onClick={() => setFavorited(ch.id, false)}
                    aria-label={t('favorites.removeAria', { name: ch.displayName })}
                    title={t('favorites.anonUnfollow')}
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {!liveComplete && followedChannels.some((ch) => !liveChannelIds.has(ch.id)) && (
        <p className="ts-fav-anon__hint" role="note">{t('favorites.anonLivePartial')}</p>
      )}

      {followedLive.length > 0 && (
        <section>
          <h2 className="ts-fav-anon__section-head">
            <LiveDot size={6} />
            <span>{t('favorites.sectionLive')}</span>
            <span className="ts-fav-anon__count">{followedLive.length}</span>
          </h2>
          <div className="ts-fav-anon__live-grid">
            {followedLive.map((s) => {
              const thumb = thumbAt(s.thumbnailUrl, 'mq');
              return (
                <Link
                  key={s.id}
                  href={`/watch/${s.platform}/${encodeURIComponent(s.platformVideoId)}`}
                  prefetch={false}
                  className="ts-fav-anon__live-card"
                >
                  <div className="ts-fav-anon__live-thumb">
                    {thumb && (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={thumb}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        referrerPolicy="no-referrer"
                      />
                    )}
                    <span className="ts-fav-anon__live-badge">
                      <LiveDot size={5} />
                      <span>
                        {s.concurrentViewers != null
                          ? formatViewerCount(s.concurrentViewers, locale)
                          : t('nav.liveShort')}
                      </span>
                    </span>
                  </div>
                  <div className="ts-fav-anon__live-body">
                    <div className="ts-fav-anon__live-title">{s.title}</div>
                    <div className="ts-fav-anon__live-chan">{s.channel.displayName}</div>
                  </div>
                </Link>
              );
            })}
          </div>
        </section>
      )}

      <p className="ts-fav-anon__hint">{t('favorites.anonMoreSignedInHint')}</p>
    </div>
  );
}

function SyncBanner() {
  const { t } = useI18n();
  return (
    <div className="ts-fav-anon__nudge" role="note">
      <span className="ts-fav-anon__nudge-icon" aria-hidden>
        <Icon name="link" size={15} />
      </span>
      <span className="ts-fav-anon__nudge-text">{t('favorites.anonSyncNudge')}</span>
      <Link
        href="/login?next=/favorites"
        prefetch={false}
        className="ts-btn ts-btn--primary ts-btn--sm"
      >
        {t('auth.login')}
      </Link>
    </div>
  );
}

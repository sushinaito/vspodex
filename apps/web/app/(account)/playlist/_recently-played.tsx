'use client';

import Link from 'next/link';
import { useI18n } from '@/components/i18n-provider';
import { LocalTime } from '@/components/local-time';
import { thumbAt } from '@/lib/img';
import type { RecentlyPlayedItem } from '@/lib/listening-history/queries';
import { externalWatchUrl } from '@/lib/platform-links';

interface Props {
  items: RecentlyPlayedItem[];
}

/**
 * "Recently played" rail. Renders above the music playlist content on the
 * Music tab. Empty state is friendly because the feature self-activates the
 * first time a signed-in user plays a track — until then there's nothing to
 * show.
 *
 * Each item links to /music/artist/<channel> when the play resolved to a
 * real performance row, falling back to the platform watch URL for
 * orphan (trackKey-only) plays where the channel join came back null.
 */
export function RecentlyPlayedRail({ items }: Props) {
  const { t } = useI18n();

  return (
    <section
      className="ts-recently-played"
      aria-labelledby="ts-recently-played-heading"
    >
      <header className="ts-recently-played__head">
        <h2 id="ts-recently-played-heading">{t('playlist.recentlyPlayed')}</h2>
      </header>

      {items.length === 0 ? (
        <div className="ts-recently-played__empty">
          <span>{t('playlist.recentlyPlayedEmpty')}</span>
        </div>
      ) : (
        <ol className="ts-recently-played__rail">
          {items.map((item, index) => {
            const thumb = thumbAt(item.thumbnailUrl, 'mq');
            const href = resolveHref(item);
            return (
              <li key={item.id} className="ts-recently-played__item">
                {href ? (
                  <Link href={href} prefetch={false} className="ts-recently-played__thumb" aria-label={item.title}>
                    {renderThumb(thumb, item)}
                  </Link>
                ) : (
                  <span className="ts-recently-played__thumb" aria-hidden>
                    {renderThumb(thumb, item)}
                  </span>
                )}
                <div className="ts-recently-played__body">
                  <span className="ts-recently-played__index" aria-hidden>
                    {index + 1}
                  </span>
                  <div className="ts-recently-played__meta">
                    <span className="ts-recently-played__title" title={item.title}>
                      {item.title}
                    </span>
                    {item.channel ? (
                      <Link
                        href={`/channel/${item.channel.slug}`}
                        prefetch={false}
                        className="ts-recently-played__channel"
                      >
                        {item.channel.displayName}
                      </Link>
                    ) : (
                      <span className="ts-recently-played__channel ts-recently-played__channel--muted">
                        {t('playlist.unknownArtist')}
                      </span>
                    )}
                    <span className="ts-recently-played__when">
                      <LocalTime date={item.playedAt} mode="relative" />
                    </span>
                  </div>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

function renderThumb(thumb: string | null, item: RecentlyPlayedItem) {
  if (thumb) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={thumb}
        alt=""
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
      />
    );
  }
  return (
    <span className="ts-recently-played__thumb-empty" aria-hidden>
      {(item.channel?.displayName ?? item.title).slice(0, 1)}
    </span>
  );
}

function resolveHref(item: RecentlyPlayedItem): string | null {
  if (item.channel) return `/music/artist/${item.channel.slug}`;
  if (item.platform && item.platformVideoId) {
    return externalWatchUrl(item.platform, item.platformVideoId);
  }
  return null;
}

import { Icon } from '@/components/console/icon';
import { MobileWatchLayout, MobileWatchBar, MobileWatchPanel } from './_mobile-watch-layout';
import { YouTubeComments } from './_comments';
/**
 * In-site watch page for a clip, reached through the third fallback in
 * page.tsx (`stream → external_stream → clip_video`).
 *
 * Clips play here through the same `PlayerSurface` as streams. Bouncing
 * viewers out to youtube.com for a clip while keeping them on-site for a
 * stream would be an arbitrary split, and the official embed satisfies the
 * ToS requirement either way.
 *
 * Deliberately narrower than the roster watch page, for the same reasons
 * ExternalWatch is: no chat (a clip is a finished VOD, there is no live
 * chat), no related-streams aside, no collaborators row, no viewer chart.
 * What it adds instead is the link back to the source stream — the thing the
 * whole licence-parsing pipeline exists to produce.
 */
import Link from 'next/link';
import { avatarAt } from '@/lib/img';
import type { Locale } from '@/lib/i18n';
import { LocalTime } from '@/components/local-time';
import { thumbAt } from '@/lib/img';
import { listSiblingClips, getSourceStreamCard } from '@/lib/clips/queries';
import type { ClipWatchData, ClipCardRow } from '@/lib/clips/queries';
import { PlayerSurface } from './_player-surface';
import { StreamDescription } from './_description';
import { ShareButton } from './_share-button';
import { tFor } from '@/lib/i18n-server';
import { siteUrl } from '@/lib/site-meta';
import { withSlotDeadline } from './_slot-deadline';
import { buildClipVideoJsonLd } from './_clip-json-ld';

interface Props {
  data: ClipWatchData;
  locale: Locale;
}

export async function ClipWatch({ data: clip, locale }: Props) {
  const t = tFor(locale);

  const externalHref = `https://www.youtube.com/watch?v=${encodeURIComponent(clip.platformVideoId)}`;
  const jsonLd = buildClipVideoJsonLd(clip, siteUrl(`/watch/youtube/${clip.platformVideoId}`));

  // The aside mirrors the stream watch page's related rail: the broadcast this
  // was cut from, then every other clip of that same broadcast. The second
  // list is the real payoff of storing `source_stream_id` — two clippers who
  // cut the same stream become discoverable from each other.
  const [sourceStream, siblings] = await Promise.all([
    withSlotDeadline('clipSource', null, async () =>
      clip.source ? getSourceStreamCard(clip.source.streamId) : null,
    ),
    withSlotDeadline('clipSiblings', [], async () =>
      clip.source ? listSiblingClips(clip.source.streamId, clip.id) : [],
    ),
  ]);

  return (
    <MobileWatchLayout key={clip.id} kind="clip" isShort={clip.isShort} title={clip.title} channelName={clip.clipChannel.displayName ?? t('clips.unknownClipper')} locale={locale} hasChat={false} hasSource={!!sourceStream} hasComments={process.env.YOUTUBE_COMMENTS_ENABLED !== '0'}>
      {/* Escape `<` so a clip title or description containing `</script>`
          can't break out of the inline script, as on the stream page. */}
      {jsonLd && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, '\\u003c') }}
        />
      )}
      <div className="ts-watch-main">
        <div className="ts-watch-player">
          <PlayerSurface
            primary={{
              streamId: clip.id,
              platform: 'youtube',
              videoId: clip.platformVideoId,
              channelHandle: null,
              channelDisplayName: clip.clipChannel.displayName ?? t('clips.unknownClipper'),
              thumbnailUrl: clip.thumbnailUrl,
              // A clip is always a finished upload — never live, never
              // scheduled. Hardcoding 'ended' keeps the player out of its
              // live-polling path.
              status: 'ended',
            }}
          />
        </div>

        <MobileWatchBar />
        <div className="mw-details" id="watch-details">
        <div className="ts-watch-titlerow">
          <h1 className="ts-watch-title">{clip.title}</h1>
        </div>

        <div className="ts-watch-channel">
          {clip.clipChannel.avatarUrl && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={avatarAt(clip.clipChannel.avatarUrl, 96) ?? undefined}
              alt=""
              className="ts-watch-channel__avatar"
              loading="lazy"
              referrerPolicy="no-referrer"
            />
          )}
          <div>
            {/* No prefetch here or on the member chips below, like every
                other watch-page link: both rendered the clipper and member
                pages on every clip view. */}
            <Link
              href={`/clips/channel/${encodeURIComponent(clip.clipChannel.platformChannelId)}`}
              prefetch={false}
              className="ts-watch-channel__name"
            >
              {clip.clipChannel.displayName ?? t('clips.unknownClipper')}
            </Link>
            <div className="ts-watch-channel__sub">
              {clip.publishedAt && <LocalTime date={clip.publishedAt.toISOString()} mode="datetime" />}
            </div>
          </div>
        </div>

        {clip.talents.length > 0 && (
          <div className="ts-clipwatch__talents">
            {clip.talents.map((talent) => (
              <Link key={talent.id} href={`/channel/${talent.slug}`} prefetch={false} className="ts-clip__talent">
                {talent.displayName}
              </Link>
            ))}
          </div>
        )}

        <div className="ts-watch-actions">
          <a href={externalHref} target="_blank" rel="noopener noreferrer" className="ts-watch-action mw-icon-action" title={t('watch.externalOnPlatform', { platform: 'YouTube' })} aria-label={t('watch.externalOnPlatform', { platform: 'YouTube' })}>
            <Icon name="youtube" size={20} />
            <span className="mw-action-label">{t('watch.externalOnPlatform', { platform: 'YouTube' })}</span>
          </a>
          {/* No timestamp share: this page takes no `startSeconds`. */}
          <ShareButton
            title={clip.title}
            channelName={clip.clipChannel.displayName ?? undefined}
          />
        </div>

        {clip.description && (
          <StreamDescription description={clip.description} />
        )}
        </div>
      </div>

      <aside className="ts-watch-aside">
        <MobileWatchPanel name="source" locale={locale}>
        {sourceStream && (
          <section>
            <h2>{t('clips.sourceStreamTitle')}</h2>
            <ul className="ts-watch-related">
              <li>
                <Link
                  href={`/watch/${sourceStream.platform}/${sourceStream.platformVideoId}`}
                  prefetch={false}
                >
                  <div className="ts-watch-related-thumb">
                    {sourceStream.thumbnailUrl && (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={thumbAt(sourceStream.thumbnailUrl, 'mq') ?? undefined}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        referrerPolicy="no-referrer"
                      />
                    )}
                  </div>
                  <div className="ts-watch-related-text">
                    <div className="ts-watch-related-title">{sourceStream.title}</div>
                    <div className="ts-watch-related-meta">
                      {sourceStream.channel.displayName}
                    </div>
                  </div>
                </Link>
              </li>
            </ul>
          </section>
        )}

        </MobileWatchPanel>
        <MobileWatchPanel name="clips" locale={locale}>
        {siblings.length > 0 && (
          <section>
            <h2>{t('clips.siblingsTitle', { count: siblings.length })}</h2>
            <ul className="ts-watch-related">
              {siblings.map((sib: ClipCardRow) => (
                <li key={sib.id}>
                  <Link
                    href={`/watch/youtube/${encodeURIComponent(sib.platformVideoId)}`}
                    prefetch={false}
                  >
                    <div className="ts-watch-related-thumb">
                      {sib.thumbnailUrl && (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={thumbAt(sib.thumbnailUrl, 'mq') ?? undefined}
                          alt=""
                          loading="lazy"
                          decoding="async"
                          referrerPolicy="no-referrer"
                        />
                      )}
                      {sib.isShort && (
                        <span className="ts-watch-related-thumb__live">SHORTS</span>
                      )}
                    </div>
                    <div className="ts-watch-related-text">
                      <div className="ts-watch-related-title">{sib.title}</div>
                      <div className="ts-watch-related-meta">
                        {sib.clipChannel.displayName ?? t('clips.unknownClipper')}
                      </div>
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        )}
        </MobileWatchPanel>
      </aside>
      <MobileWatchPanel name="comments" locale={locale}>
        {process.env.YOUTUBE_COMMENTS_ENABLED !== '0' && <YouTubeComments key={clip.platformVideoId} videoId={clip.platformVideoId} locale={locale} />}
      </MobileWatchPanel>
    </MobileWatchLayout>
  );
}

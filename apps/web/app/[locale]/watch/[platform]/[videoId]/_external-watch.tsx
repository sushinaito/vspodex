import Link from 'next/link';
/**
 * Temporary watch page for an APPROVED external (non-roster) talent's
 * stream, sourced from the `external_stream` table.
 *
 * Stripped-down version of the main WatchPage component:
 *   - Same PlayerSurface — the YouTube embed renders identically.
 *   - Channel row points OFF-SITE to external_streamer.channel_url
 *     because we have no internal /channel/<slug> for an external talent.
 *   - No CollaboratorsRow — we don't track who collabed with the
 *     external (we'd need the external_streamer to also be classified as
 *     a HOST for that).
 *   - No related-streams aside, no NextUpCard, no ChatHighlights — these
 *     all assume a roster channel.
 *   - No MultiViewSuggestBanner — the banner's collaborator detection is
 *     keyed off roster stream IDs. Multi-view ITSELF works here: the page
 *     mounts the same `PlayerSurface`, so a guest POV can be the main
 *     window of a `?mv=` layout built on the home feed.
 *   - Platform-native live chat embed (`<Chat>`) IS rendered for live /
 *     scheduled streams, since YouTube's `/live_chat` iframe is keyed off
 *     `platformVideoId` and works the same for any video.
 *
 * Returns a small "Temporary" notice + an "expires at" line so the user
 * understands this page won't stick around. After expires_at the route
 * returns 404 (the query in getExternalStreamByPlatformId filters it
 * out).
 */
import { avatarAt } from '@/lib/img';
import type { ExternalStreamWatchData } from '@/lib/streams/queries';
import { toIsoOrNull } from '@/lib/utils';
import { LocalTime } from '@/components/local-time';
import { StreamLiveState } from '@/components/stream-live-state';
import { LiveStatusPill } from '@/components/live-stream-pills';
import type { Locale } from '@/lib/i18n';
import { siteUrl } from '@/lib/site-meta';
import { PlayerSurface } from './_player-surface';
import { MobileWatchLayout, MobileWatchBar, MobileWatchPanel } from './_mobile-watch-layout';
import { StreamDescription } from './_description';
import { ShareButton } from './_share-button';
import { Chat } from './_chat';
import { externalWatchUrl, platformLabel } from '@/lib/platform-links';
import { tFor } from '@/lib/i18n-server';
import type { ExternalCollaboratorCandidate } from '@/lib/streams/multi-view-suggest';
import type { LiveCandidate, SelectedItem } from './_multi-view/model';
import { safeExternalHref } from '@/lib/security/external-href';

interface Props {
  data: ExternalStreamWatchData;
  locale: Locale;
  /** Pre-built `?mv=` selection to mount immediately (desktop only). */
  initialActivation?: SelectedItem[] | null;
  /** Event roster POVs resolved server-side for the deep link. */
  extraCandidates?: LiveCandidate[];
  /** Other external guests of the same event. */
  externalCandidates?: ExternalCollaboratorCandidate[];
}

export function ExternalWatch({
  data: s,
  locale,
  initialActivation = null,
  extraCandidates = [],
  externalCandidates = [],
}: Props) {
  // Never render an unvetted string as an href — see lib/security/external-href.
  const channelHref = safeExternalHref(s.external.channelUrl);
  const t = tFor(locale);
  const label = platformLabel(s.platform);
  const externalHref = externalWatchUrl(s.platform, s.platformVideoId);
  // Same rule as the roster watch page (page.tsx `showChat`): both platforms
  // host chat on scheduled + live so the embed is already in the tree when
  // the snapshot flips. Ended YouTube replays have no embeddable replay chat
  // for third-party origins, so we skip them.
  const chatVisible = s.status !== 'ended';
  // The sentence (and its punctuation, which differs per locale) lives in the
  // translation; split on a sentinel so the relative time can be a component.
  const [expiresPrefix = '', expiresSuffix = ''] = t('watch.externalTempNotice', {
    time: '\u0000',
  }).split('\u0000');

  // Minimal JSON-LD so search engines that hit this page understand it's
  // a video and don't mis-rank it as "low quality" content. Match the
  // structure used by the roster watch page so SEO tooling sees the same
  // shape.
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'VideoObject',
    name: s.title,
    description: s.description ?? s.title,
    thumbnailUrl: s.thumbnailUrl ?? undefined,
    uploadDate:
      toIsoOrNull(s.actualStartAt) ?? toIsoOrNull(s.scheduledStartAt) ?? toIsoOrNull(s.actualEndAt) ?? undefined,
    contentUrl: externalWatchUrl(s.platform, s.platformVideoId),
    url: siteUrl(`/watch/${s.platform}/${s.platformVideoId}`),
    author: {
      '@type': 'Person',
      name: s.external.displayName,
      url: s.external.channelUrl ?? undefined,
    },
  };

  return (
    // Same phone shell as the roster watch page (player on top, one panel
    // below, details behind the bar's toggle). No comments, monitor or clips
    // panels here — see the header comment for what this page leaves out.
    <MobileWatchLayout
      key={s.id}
      kind={s.status === 'ended' ? 'archive' : s.status}
      title={s.title}
      channelName={s.external.displayName}
      locale={locale}
      status={
        s.status === 'ended' ? undefined : (
          <LiveStatusPill platform={s.platform} videoId={s.platformVideoId} initialStatus={s.status} />
        )
      }
      hasChat={chatVisible}
      hasComments={false}
      hasMonitor={false}
      hasClips={false}
    >
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, '\\u003c') }}
      />
      <div className="ts-watch-meta">
        {s.permanentLiveEnabled && <p><Link prefetch={false} href={`/${locale}/live/external/${s.external.id}/${s.platform}`}>{t('watch.externalLiveCurrent')}</Link></p>}
        <div className="ts-watch-player">
          <PlayerSurface
            primary={{
              streamId: s.id,
              platform: s.platform,
              videoId: s.platformVideoId,
              channelHandle: s.external.platformHandle,
              channelDisplayName: s.external.displayName,
              thumbnailUrl: s.thumbnailUrl,
              status: s.status,
            }}
            initialActivation={initialActivation}
            extraCandidates={extraCandidates}
            externalCandidates={externalCandidates}
          />
        </div>

        <MobileWatchBar />

        <div className="mw-details" id="watch-details">
        <div className="ts-watch-titlerow">
          <h1 className="ts-watch-title">{s.title}</h1>
          <div className="ts-watch-pills">
            <LiveStatusPill platform={s.platform} videoId={s.platformVideoId} initialStatus={s.status} />
            <span className={`ts-pill ts-pill--platform ts-pill--${s.platform}`}>{label}</span>
            {/* "External" pill makes it visually clear this isn't a roster
                page — same surface the chip strip badges use. */}
            <span className="ts-pill ts-pill--external" title={t('watch.externalPillTitle')}>
              {t('watch.externalPill')}
            </span>
          </div>
        </div>

        <div className="ts-watch-channelrow">
          {channelHref ? (
            <a
              href={channelHref}
              target="_blank"
              rel="noopener noreferrer nofollow"
              className="ts-watch-channel"
            >
              <ChannelInner avatarUrl={s.external.avatarUrl} displayName={s.external.displayName} handle={s.external.platformHandle} />
            </a>
          ) : (
            <span className="ts-watch-channel">
              <ChannelInner avatarUrl={s.external.avatarUrl} displayName={s.external.displayName} handle={s.external.platformHandle} />
            </span>
          )}

          <div className="ts-watch-actions">
            <a href={externalHref} target="_blank" rel="noopener noreferrer" className="ts-watch-action">
              <span aria-hidden>▶</span>
              {t('watch.externalOnPlatform', { platform: label })}
            </a>
            {/* No timestamp share: this page takes no `startSeconds`. */}
            <ShareButton
              title={s.title}
              channelName={s.external.displayName}
            />
          </div>
        </div>

        <div className="mw-extra-details ts-watch-extras">
        <p className="ts-watch-temp-notice" role="status">
          <strong>{t('watch.externalTempTitle')}</strong> {expiresPrefix}
          <LocalTime date={s.expiresAt.toISOString()} mode="relative" />
          {expiresSuffix}
        </p>

        <StreamLiveState
          platform={s.platform}
          videoId={s.platformVideoId}
          className="text-sm text-[hsl(var(--muted-foreground))]"
          showViewers={false}
          initial={{
            status: s.status,
            concurrentViewers: null,
            actualStartAt: toIsoOrNull(s.actualStartAt),
            actualEndAt: toIsoOrNull(s.actualEndAt),
            scheduledStartAt: toIsoOrNull(s.scheduledStartAt),
          }}
        />

        {s.description && <StreamDescription description={s.description} />}
        </div>
        </div>
      </div>

      {chatVisible && (
        <aside className="ts-watch-aside">
          <MobileWatchPanel name="chat" locale={locale}>
            <Chat
              primary={{
                streamId: s.id,
                platform: s.platform,
                videoId: s.platformVideoId,
                channelHandle: s.external.platformHandle,
                channelDisplayName: s.external.displayName,
              }}
              chatMode="live"
            />
          </MobileWatchPanel>
        </aside>
      )}
    </MobileWatchLayout>
  );
}

function ChannelInner({
  avatarUrl,
  displayName,
  handle,
}: {
  avatarUrl: string | null;
  displayName: string;
  handle: string | null;
}) {
  return (
    <>
      {avatarUrl && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={avatarAt(avatarUrl, 96) ?? avatarUrl}
          alt=""
          className="ts-watch-channel__avatar"
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
        />
      )}
      <div>
        <div className="ts-watch-channel__name">{displayName}</div>
        {handle && <div className="ts-watch-channel__sub">@{handle}</div>}
      </div>
    </>
  );
}

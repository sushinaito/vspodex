import { Icon } from '@/components/console/icon';
import { MobileWatchLayout, MobileWatchBar, MobileWatchPanel } from './_mobile-watch-layout';
import { CollaboratorRefresh } from './_collaborator-refresh';
import { cache, Suspense } from 'react';
import { notFound } from 'next/navigation';
import Link from 'next/link';
import type { Metadata } from 'next';
import { getStreamByPlatformId, getExternalStreamByPlatformId, listChannelStreams } from '@/lib/streams/queries';
import type { StreamCardRow } from '@/lib/streams/card-projection';
import { GameChip } from '@/components/game-chip';
import { ExternalWatch } from './_external-watch';
import {
  getLiveCollaboratorStreams,
  getExternalCollaboratorCandidates,
  extraCandidatesFromLiveCollaborators,
  type ExternalCollaboratorCandidate,
} from '@/lib/streams/multi-view-suggest';
import { decodeMvParam } from '@/lib/multi-view';
import {
  mergeWatchExtraCandidates,
  selectMvActivation,
  shouldOfferMultiViewSuggest,
} from '@/lib/streams/multi-view-deep-link';
import {
  getOngoingEventMultiViews,
  type OngoingEventRosterStream,
} from '@/lib/events/ongoing';
import { LocalTime } from '@/components/local-time';
import { StreamLiveState } from '@/components/stream-live-state';
import { LiveStatusPill, LiveViewerPill } from '@/components/live-stream-pills';
import { AvailabilityBadge, availabilityTone } from '@/components/members-only-badge';
import { avatarAt, thumbAt } from '@/lib/img';
import { formatViewerCount, toIsoOrNull } from '@/lib/utils';
import { tFor } from '@/lib/i18n-server';
import { localeFromParams } from '@/lib/i18n-route';
import { decodeRouteParam } from '@/lib/route-params';
import type { Locale } from '@/lib/i18n';
import { getRouteAlternates, SITE_NAME, siteUrl } from '@/lib/site-meta';
import { clipMetaDescription, watchMetaDescription } from '@/lib/seo-descriptions';
import { Chat } from './_chat';
import { ChatRestoreBar, ChatThemeButton } from './_chat-controls';
import { ShareButton } from './_share-button';
import { MAX_WATCH_START_SECONDS, watchShareHonoursTimestamp } from '@/lib/share';
import { FavoriteButton } from '@/components/favorite-button';
import { WatchQuickActions } from './_quick-actions';
import { PlayerSurface } from './_player-surface';
import { StreamEndedBanner } from './_stream-ended-banner';
import { WatchProgressReporter } from './_watch-progress';
import { ResumePrompt } from './_resume-prompt';
import { CollaboratorsRow } from './_collaborators';
import { EventParticipationRow } from './_event-participation';
import { StreamDescription } from './_description';
import { YouTubeComments } from './_comments';
import { MultiViewSuggestBanner } from './_multi-view-suggest-banner';
import { NextUpCard } from './_next-up';
import { ChatHighlights } from './_chat-highlights';
import { DeferredNotes } from './_deferred-notes';
import { getSession } from '@/lib/auth/session';
import { getWatchProgress } from '@/lib/watch-history/queries';
import { listStreamNotesForUser } from '@/lib/notes/queries';
import { getStreamMonitorSeries } from '@/lib/chat/queries';
import { WatchClips } from './_clips';
import { withSlotDeadline } from './_slot-deadline';
import { withRequiredReadDeadline } from './_required-deadline';
import { SubtitleStrip } from './_subtitles';
import { ClipWatch } from './_clip-watch';
import { getClipByPlatformId } from '@/lib/clips/queries';
import '../../../clips/clips.css';
import { embedStreamUrl, externalStreamUrl, platformLabel as platformLabelFor } from '@/lib/platform-links';

interface PageProps {
  params: Promise<{ locale: string; platform: string; videoId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

// PR #31 made every route read cookies() in the layout for server-rendered
// header auth, which forces dynamic rendering. Combined with the previous
// `revalidate = 30` ISR config that lived here, Next 15 throws
// DYNAMIC_SERVER_USAGE because static caching and cookies() are mutually
// exclusive, so the page became dynamic.
//
// The sentence that used to close this note — that the CDN absorbs
// steady-state traffic via a per-route s-maxage the response sets implicitly
// — was false. `force-dynamic` makes Next emit
// `cache-control: private, no-cache, no-store`; there is no s-maxage, and
// production served `x-vercel-cache: MISS` on every request (measured
// 2026-08-21). The belief was load-bearing: it is why `watch/` was excluded
// from the middleware matcher, to protect caching that was never happening.
//
// The root-layout cause is now fixed and other public routes are genuinely
// cached, but this page is not yet: it reads `searchParams` for its
// multi-view and clip state, and `force-static` would silently blank those
// rather than fail. Making it cacheable means moving that state off
// searchParams first. Until then this route is dynamic on purpose — check the
// response header, not this comment, before assuming otherwise.
export const dynamic = 'force-dynamic';

// Blast-radius cap, not a performance target: this page renders in ~1-2s.
// Without it the route inherits the platform default (300s), so a single
// server component that never settles pins a function slot for five minutes.
// That is exactly what a nested `unstable_cache` did here — see the note on
// getSubtitledVideoKeys — and the damage was not the broken page but the
// concurrency exhaustion behind it, which made unrelated routes queue and
// the whole site feel laggy. A cap fails a stuck render fast enough that it
// costs one slot briefly instead of monopolising the pool.
//
// 40, not 20: during the 2026-08-15 Supavisor stall episode the kills were
// renders that were slow, not stuck — each cold connect burns its 5s
// connect_timeout plus cachedQuery's 5s soft deadline before the retry lands,
// and two such cycles on the critical path (stream row, then a streamed-tail
// child) overran 20s. 40 rides out a stall-retry-succeed sequence while still
// releasing a genuinely wedged slot 7.5× sooner than the platform default.
export const maxDuration = 40;

/** A YouTube video id, for the staging live-subtitle preview (the only fallback that renders an unknown id). */

// Per-request dedup: generateMetadata and the page body both need the stream
// row, and on a cold data cache each call would otherwise run its own DB
// round-trip (the cachedQuery bypass path doesn't share in-flight promises).
// React `cache` lives here rather than in lib/streams/queries.ts because that
// module deliberately stays React-free.
const getStreamOnce = cache((...args: Parameters<typeof getStreamByPlatformId>) =>
  withRequiredReadDeadline('stream', () => getStreamByPlatformId(...args)),
);
const getExternalOnce = cache((...args: Parameters<typeof getExternalStreamByPlatformId>) =>
  withRequiredReadDeadline('external', () => getExternalStreamByPlatformId(...args)),
);
const getClipOnce = cache((videoId: string) =>
  withRequiredReadDeadline('clip', () => getClipByPlatformId(videoId)),
);

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { platform, videoId: rawVideoId } = await params;
  const videoId = decodeRouteParam(rawVideoId);
  if (platform !== 'youtube' && platform !== 'twitch') return {};
  const s = await getStreamOnce(platform, videoId);
  if (s) {
    return {
      title: `${s.title} · ${s.channel.displayName}`,
      // The search snippet gets the date, length and category so a channel's
      // videos stop sharing one snippet; share cards below keep the channel.
      description: watchMetaDescription(await localeFromParams(params), s),
      alternates: getRouteAlternates(`/watch/${platform}/${videoId}`),
      // `og:title` carries the site name explicitly because a share card is
      // read out of context — the reader sees the embed, not our domain. The
      // description is the channel rather than the title again; both fields
      // being the stream title made the Discord embed print the same line
      // twice. `images` is intentionally absent: the sibling
      // opengraph-image/twitter-image routes supply it, and a value here
      // would re-introduce the raw letterboxed platform thumbnail.
      openGraph: {
        title: `${s.title} - ${SITE_NAME}`,
        description: s.channel.displayName,
        type: 'website',
      },
      // Without an explicit block the watch page inherits the root layout's
      // twitter card, which advertises the generic site image and site
      // description on every stream URL.
      twitter: {
        card: 'summary_large_image',
        title: `${s.title} - ${SITE_NAME}`,
        description: s.channel.displayName,
      },
    };
  }
  // External fallback. We still emit metadata so the temp page renders
  // proper share cards, but skip `alternates` because we don't have
  // localized routes for temp pages.
  const ext = await getExternalOnce(platform, videoId);
  if (!ext) {
    const clip = platform === 'youtube' ? await getClipOnce(videoId) : null;
    if (!clip) return {};
    return {
      title: `${clip.title} · ${clip.clipChannel.displayName ?? SITE_NAME}`,
      description: clipMetaDescription(await localeFromParams(params), clip),
      alternates: getRouteAlternates(`/watch/${platform}/${videoId}`),
      openGraph: {
        title: `${clip.title} - ${SITE_NAME}`,
        description: clip.clipChannel.displayName ?? undefined,
        type: 'website',
      },
      twitter: {
        card: 'summary_large_image',
        title: `${clip.title} - ${SITE_NAME}`,
        description: clip.clipChannel.displayName ?? undefined,
      },
    };
  }
  return {
    title: `${ext.title} · ${ext.external.displayName}`,
    description: ext.external.displayName,
    openGraph: {
      title: `${ext.title} - ${SITE_NAME}`,
      description: ext.external.displayName,
      type: 'website',
    },
    twitter: {
      card: 'summary_large_image',
      title: `${ext.title} - ${SITE_NAME}`,
      description: ext.external.displayName,
    },
    // External pages are temporary; signal "noindex" so search engines
    // don't index a URL that will 404 in 24h.
    robots: { index: false, follow: true },
  };
}

/**
 * Build the schema.org VideoObject (or BroadcastEvent-wrapped VideoObject for
 * live streams) JSON-LD. Google uses this to render the rich-result video card
 * in search and "live now" badges for live broadcasts.
 */
type StreamDetail = NonNullable<Awaited<ReturnType<typeof getStreamByPlatformId>>>;

function buildVideoJsonLd(s: StreamDetail, pageUrl: string): Record<string, unknown> {
  const embedUrl = embedStreamUrl(s.platform, s.platformVideoId, {
    status: s.status,
    channelHandle: s.channelPlatformHandle,
  });
  const contentUrl = externalStreamUrl(s.platform, s.platformVideoId, {
    status: s.status,
    channelHandle: s.channelPlatformHandle,
  });
  const uploadDate =
    toIsoOrNull(s.actualStartAt) ?? toIsoOrNull(s.scheduledStartAt) ?? toIsoOrNull(s.actualEndAt);
  const startIso = toIsoOrNull(s.actualStartAt);
  const endIso = toIsoOrNull(s.actualEndAt);
  const video: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'VideoObject',
    name: s.title,
    description: s.description ?? s.title,
    thumbnailUrl: s.thumbnailUrl ?? undefined,
    uploadDate: uploadDate ?? undefined,
    contentUrl,
    embedUrl,
    url: pageUrl,
    author: {
      '@type': 'Person',
      name: s.channel.displayName,
      url: siteUrl(`/channel/${s.channel.slug}`),
    },
  };
  if (s.status === 'live' || s.status === 'scheduled') {
    // Wrap as a BroadcastEvent so Google can show the "Live now" / scheduled
    // badge. publication.isLiveBroadcast distinguishes live vs upcoming.
    video.publication = {
      '@type': 'BroadcastEvent',
      isLiveBroadcast: true,
      startDate: startIso ?? toIsoOrNull(s.scheduledStartAt) ?? undefined,
      endDate: toIsoOrNull(s.actualEndAt) ?? undefined,
    };
  } else if (s.status === 'ended' && endIso) {
    video.publication = {
      '@type': 'BroadcastEvent',
      isLiveBroadcast: true,
      startDate: startIso ?? toIsoOrNull(s.scheduledStartAt) ?? undefined,
      endDate: endIso,
    };
    if (startIso) {
      const dur = toIsoDuration(new Date(startIso), new Date(endIso));
      if (dur) video.duration = dur;
    }
  }
  return video;
}

/**
 * Format an interval as ISO 8601 duration (PT#H#M#S). Returns null for
 * non-positive intervals so we don't emit a misleading `PT0S` on bad data.
 */
function toIsoDuration(start: Date, end: Date): string | null {
  const ms = end.getTime() - start.getTime();
  if (!Number.isFinite(ms) || ms <= 0) return null;
  let secs = Math.floor(ms / 1000);
  const h = Math.floor(secs / 3600);
  secs -= h * 3600;
  const m = Math.floor(secs / 60);
  const s = secs - m * 60;
  let out = 'PT';
  if (h > 0) out += `${h}H`;
  if (m > 0) out += `${m}M`;
  if (s > 0 || (h === 0 && m === 0)) out += `${s}S`;
  return out;
}

/**
 * Parse the `?t=` resume parameter. Accepts a plain second count (what
 * /history emits) and YouTube's `1h2m3s` / `90s` shorthand, so a link copied
 * from YouTube keeps working. Returns null for anything malformed rather than
 * throwing — a junk `?t=` should start the video at 0:00, not 404 the page.
 */
function parseStartSeconds(raw: string | string[] | undefined): number | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value) return null;

  const plain = Number(value);
  if (Number.isFinite(plain)) return clampSeconds(plain);

  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(value.trim());
  if (!m || (!m[1] && !m[2] && !m[3])) return null;
  const total = Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
  return clampSeconds(total);
}

function clampSeconds(n: number): number | null {
  if (!Number.isFinite(n) || n <= 0) return null;
  // 24h ceiling — longer than any real broadcast. Share links stop offering
  // `?t=` past it (lib/share.ts), so the two stay in step.
  return Math.min(MAX_WATCH_START_SECONDS, Math.floor(n));
}

export default async function WatchPage({ params, searchParams }: PageProps) {
  const { platform, videoId: rawVideoId } = await params;
  // `?t=` is the resume link emitted by /history (and shareable by hand). The
  // player only ever starts where this says — a saved position is NOT applied
  // silently on an ordinary revisit, so opening a stream from the feed always
  // begins where the viewer expects.
  const sp = await searchParams;
  const startSeconds = parseStartSeconds(sp.t);
  // `?mv=` is the event watch-together deep link built by the home-page
  // picker. Strictly parsed; anything malformed degrades to a plain watch
  // page rather than erroring.
  const mvLink = decodeMvParam(sp.mv);
  // Next hands this segment to the page component still percent-encoded
  // but decodes it for generateMetadata and opengraph-image, so every
  // entry point normalizes it. See lib/route-params.ts.
  const videoId = decodeRouteParam(rawVideoId);

  if (platform !== 'youtube' && platform !== 'twitch') notFound();
  // Match the locale layout and explicit links, even when the saved preference
  // differs. Reuse this route locale for every server-rendered Watch variant.
  const [locale, s] = await Promise.all([
    localeFromParams(params),
    getStreamOnce(platform, videoId),
  ]);
  if (!s) {
    // External-streamer fallback. The temp 24h watch page (sourced from
    // `external_stream`) renders a stripped-down variant of this UI —
    // no chat ingest, no related-streams sidebar, no multi-view banner.
    // After expires_at the query returns null and we 404 below.
    const ext = await getExternalOnce(platform, videoId);
    if (ext) {
      // This page hosts the multi-view surface too (via PlayerSurface), so a
      // `?mv=` link whose main POV is an external guest has to resolve here
      // as well — otherwise picking a guest as the main window would land on
      // a page that silently dropped every tile.
      let mv = null;
      if (mvLink && ext.status === 'live') {
        const events = await withSlotDeadline('externalMvEvent', [], () => getOngoingEventMultiViews());
        const event = events.find((e) => e.eventIds.includes(mvLink.eventId)) ?? null;
        if (event) mv = selectMvActivation(mvLink, event, ext.id);
      }
      return (
        <ExternalWatch
          data={{ ...ext, permanentLiveEnabled: process.env.EXTERNAL_LIVE_PAGES_ENABLED === '1' }}
          locale={locale}
          initialActivation={mv?.activation ?? null}
          extraCandidates={mv?.extraCandidates ?? []}
          externalCandidates={mv?.externalCandidates ?? []}
        />
      );
    }
    // Third fallback: a clip. Clips play in-site through the same player as
    // streams rather than bouncing the viewer to youtube.com.
    const clip = platform === 'youtube' ? await getClipOnce(videoId) : null;
    if (clip) return <ClipWatch data={clip} locale={locale} />;
    notFound();
  }
  const t = tFor(locale);
  const collabRefreshEnabled = process.env.WATCH_COLLAB_REFRESH_ENABLED === '1';

  const platformLabel = platformLabelFor(s.platform);
  // Ended-Twitch redirect rule lives in externalStreamUrl (platform-links).
  const externalHref = externalStreamUrl(s.platform, s.platformVideoId, {
    status: s.status,
    channelHandle: s.channelPlatformHandle,
  });

  const chatVisible = showChat(s.platform, s.status);
  // Language of the platform-supplied text (title, description). The roster
  // is VSpo, so everything is Japanese except the EN branch; the pills and
  // chrome around it stay in the UI locale.
  const contentLang = s.channel.country === 'EN' ? 'en' : 'ja';
  // YouTube serves a chat replay (scrolls in sync with the recorded video) at
  // `/live_chat_replay` for ended streams. Anything else is plain live chat.
  const chatMode: 'live' | 'replay' = s.status === 'ended' ? 'replay' : 'live';
  const canonicalUrl = siteUrl(`/watch/${platform}/${videoId}`);
  const jsonLd = buildVideoJsonLd(s, canonicalUrl);

  // Start optional reads with the other slots, but do not make the player
  // wait for a closed notes drawer or an auxiliary chart. Each promise has
  // its own rejection/deadline containment before entering the streamed tail.
  // Keep session, resume and multiview initialization in the primary gate:
  // late optional data must not remount or seek the player.
  const initialNotes = withSlotDeadline('notes', [], async () => {
    const session = await getSession();
    if (!session?.profile) return [];
    return (await listStreamNotesForUser(session.profile.id, s.id)).map((n) => ({
      id: n.id,
      body: n.body,
      positionSeconds: n.positionSeconds,
      createdAt: n.createdAt.toISOString(),
    }));
  });
  const monitor = withSlotDeadline('monitor', null, async () =>
    s.platform === 'youtube'
      ? getStreamMonitorSeries(s.id, s.actualStartAt, s.actualEndAt)
      : null,
  );
  const [
    liveCollaborators,
    externalCollaboratorCandidates,
    session,
    watchProgress,
    mvEvent,
  ] = await Promise.all([
      // Suggest opening multi-view only when both the host and at least one
      // detected collaborator are currently live. For ended / scheduled
      // streams the multi-view secondaries wouldn't be live either, so we
      // skip the query. Roster picks also carry a full LiveCandidate payload
      // merged into extraCandidates so banner / auto-enter IDs resolve even
      // when the collaborator is outside the /api/streams/live top-24 cap.
      withSlotDeadline('collaborators', [], async () =>
        s.status === 'live' ? getLiveCollaboratorStreams(s.id) : [],
      ),
      // External collaborators (temp watch pages of approved
      // external_streamers mentioned on this host) seeded into the multi-view
      // candidate panel. `/api/streams/live` only knows about roster
      // channels, so externals need this static server-prop path to appear
      // as selectable tiles.
      withSlotDeadline('externalCollaborators', [], async () =>
        s.status === 'live' ? getExternalCollaboratorCandidates(s.id) : [],
      ),
      // Session on its own. It used to be chained with the notes read below
      // and returned as one `{ session, initialNotes }` slot — which meant a
      // slow or failing notes query took the session down with it, and the
      // watch-progress heartbeat (gated on `session?.profile`) silently never
      // mounted for a signed-in viewer. That is exactly what happened in
      // production: one archive logged a single write across several visits
      // while a live stream in the same session kept updating, and the route
      // had a 40s `maxDuration` kill in the same window. Anything that needs
      // only the session must not be able to lose it to an unrelated query.
      //
      // `getSession()` is React-cached per request, so the notes slot above
      // reuses this same call rather than paying a second round-trip.
      withSlotDeadline('session', null, () => getSession()),
      // Saved resume point, for the "continue watching" prompt. Archives only
      // — a live broadcast stores no position to return to.
      withSlotDeadline('watchProgress', null, async () => {
        if (s.status !== 'ended') return null;
        const session = await getSession();
        if (!session?.profile) return null;
        return getWatchProgress(session.profile.id, s.id);
      }),
      // Event candidates for a `?mv=` deep link. Fetched server-side because
      // /api/streams/live caps at the top-24 by viewers — an event POV
      // outside that cap (or an external guest detected via a sibling POV)
      // would otherwise never resolve into a tile. Reuses the home banner's
      // cachedQuery, so this is normally a data-cache hit, not a new query.
      withSlotDeadline('mvEvent', null, async () => {
        if (!mvLink || s.status !== 'live') return null;
        const events = await getOngoingEventMultiViews();
        // Match by membership, not the representative id: team folding means
        // a link minted against one sub-event resolves to the whole group —
        // `eventIds` also carries sibling sub-events whose own POVs have
        // ended, so the link outlives the curated team's broadcasts.
        return events.find((ev) => ev.eventIds.includes(mvLink.eventId)) ?? null;
      }),
  ]);

  // Validate the deep-link selection against what is actually still live:
  // ids not in the event's candidate set are dropped (the stream ended, or
  // the param was hand-mangled), and an empty survivor list deactivates the
  // deep link entirely. The primary is implicit — its own id only survives
  // as a chat tile, mirroring the surface's trim rule.
  let mvActivation: Array<{ kind: 'stream' | 'chat'; candidateId: string }> | null = null;
  let mvExtraCandidates: OngoingEventRosterStream[] = [];
  let mvExternalCandidates: ExternalCollaboratorCandidate[] = [];
  if (mvLink && mvEvent) {
    const mv = selectMvActivation(mvLink, mvEvent, s.id);
    if (mv) {
      mvActivation = mv.activation;
      mvExtraCandidates = mv.extraCandidates;
      mvExternalCandidates = mv.externalCandidates;
    }
  }
  // Merge event externals into the host's own external candidates (dedupe by
  // temp-page id; the host's row wins, they're identical in practice).
  const hostExternalIds = new Set(externalCollaboratorCandidates.map((x) => x.streamId));
  const mergedExternalCandidates = [
    ...externalCollaboratorCandidates,
    ...mvExternalCandidates.filter((x) => !hostExternalIds.has(x.streamId)),
  ];

  return (
    <CollaboratorRefresh
      key={s.id}
      streamId={s.id}
      platform={s.platform}
      videoId={s.platformVideoId}
      initialStatus={s.status}
      enabled={collabRefreshEnabled}
    >
    <MobileWatchLayout key={s.id} kind={s.status === 'ended' ? 'archive' : s.status} title={s.title} channelName={s.channel.displayName} locale={locale} status={s.status === 'ended' ? undefined : <LiveStatusPill platform={s.platform} videoId={s.platformVideoId} initialStatus={s.status} />} hasChat={chatVisible} hasComments={s.platform === 'youtube' && process.env.YOUTUBE_COMMENTS_ENABLED !== '0'} hasMonitor={s.platform === 'youtube'}>
      {/* JSON-LD VideoObject (BroadcastEvent for live/scheduled). Enables the
          Google search rich result + "Live now" badge. Escape `<` so that a
          stream title or description containing `</script>` can't break out
          of the inline script — JSON.stringify alone does not escape it. */}
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, '\\u003c') }}
      />
      <div className="ts-watch-meta">
        {/* Keep listening on event links too; only initial entry is suppressed
            because the event picker already chose the viewer's layout. */}
        {(collabRefreshEnabled || liveCollaborators.length > 0) && (
          <MultiViewSuggestBanner
            primaryStreamId={s.id}
            allowInitialEntry={shouldOfferMultiViewSuggest(mvActivation)}
            collaborators={liveCollaborators.map((c) => ({
              streamId: c.streamId,
              displayName: c.channelDisplayName,
              avatarUrl: c.channelAvatarUrl,
              inferred: c.kind === 'roster' && c.inferred,
            }))}
          />
        )}
        {/* Watch-history heartbeat. Renders nothing; signed-in only, so a
            signed-out visit does no work and writes nothing. */}
        {session?.profile && (
          <WatchProgressReporter streamId={s.id} isLive={s.status !== 'ended'} />
        )}
        {watchProgress && startSeconds == null && (
          <ResumePrompt
            resumeSeconds={watchProgress.resumeSeconds}
            durationSeconds={watchProgress.durationSeconds}
          />
        )}
        {/* The archive was made private or removed on YouTube (the worker's
            archive-availability lane). The player stays: a wrong tag then
            only shows a wrong message, and YouTube's own player says why. */}
        {s.archiveUnavailable === true && (
          <p className="ts-watch-unavailable" role="note">
            {t('watch.archiveUnavailableNotice')}{' '}
            <a href={externalHref} target="_blank" rel="noopener noreferrer">
              {t('watch.externalOnPlatform', { platform: platformLabel })}
            </a>
          </p>
        )}
        <div className="ts-watch-player">
          <PlayerSurface
            primary={{
              streamId: s.id,
              platform: s.platform,
              videoId: s.platformVideoId,
              channelHandle: s.channelPlatformHandle,
              channelDisplayName: s.channel.displayName,
              thumbnailUrl: s.thumbnailUrl,
              status: s.status,
              startSeconds: s.status === 'ended' ? startSeconds : null,
            }}
            externalCandidates={mergedExternalCandidates}
            eventExternalCandidates={mvExternalCandidates}
            eventExtraCandidates={mvExtraCandidates}
            inferredExtraCandidates={extraCandidatesFromLiveCollaborators(liveCollaborators.filter(c => c.kind === 'roster' && c.inferred))}
            extraCandidates={mergeWatchExtraCandidates(
              s.id,
              mvExtraCandidates,
              extraCandidatesFromLiveCollaborators(liveCollaborators),
            )}
            initialActivation={mvActivation}
          />
        </div>
        {/* Translated-subtitle strip — renders only when a
            pre-generated cue file exists for this video (see _subtitles.tsx).
            YouTube-only: the time registry publisher is the YT player.
            Opt-in: the rail starts collapsed and the first activation goes
            through the AI-accuracy notice, which is why it needs auth state. */}
        {s.platform === 'youtube' && (
          <SubtitleStrip
            platform={s.platform}
            videoId={s.platformVideoId}
            key={session?.profile?.id ?? 'guest'}
            initialAppearance={session?.profile?.subtitleAppearance}
            signedIn={!!session?.profile}
            noticeAcknowledged={!!session?.profile?.aiSubtitleNoticeAckAt}
          />
        )}

        <MobileWatchBar />
        {/* Live → ended handover cue. Keyed per video: state is per-mount and
            must not follow a watch→watch client navigation. */}
        <StreamEndedBanner
          key={`${s.platform}:${s.platformVideoId}`}
          platform={s.platform}
          videoId={s.platformVideoId}
          initialStatus={s.status}
        />

        <div className="mw-details" id="watch-details">
        <div className="ts-watch-titlerow">
          <h1 className="ts-watch-title" lang={contentLang}>{s.title}</h1>
        </div>

        <div className="ts-watch-channelrow">
          <div className="ts-watch-channel-group">
            <Link href={`/channel/${s.channel.slug}`} prefetch={false} className="ts-watch-channel">
              {s.channel.avatarUrl && (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={avatarAt(s.channel.avatarUrl, 96) ?? undefined}
                  alt=""
                  className="ts-watch-channel__avatar"
                  loading="lazy"
                  decoding="async"
                  referrerPolicy="no-referrer"
                />
              )}
              <div>
                <div className="ts-watch-channel__name">{s.channel.displayName}</div>
                <div className="ts-watch-channel__sub">@{s.channel.slug}</div>
              </div>
            </Link>
            <FavoriteButton
              channelId={s.channel.id}
              loginNext={`/watch/${platform}/${videoId}`}
            />
          </div>

          <div className="ts-watch-actions ts-watch-actions--stream">
            <DeferredNotes
              key={s.id}
              label={t('watch.notesTitle')}
              loadingLabel={t('common.loading')}
              streamId={s.id}
              platform={s.platform}
              streamStatus={s.status}
              signedIn={!!session?.profile}
              initialNotes={initialNotes}
              redirectTo={`/watch/${platform}/${videoId}`}
            />
            {/* Desktop keeps chat theme in the chat toolbar; mobile has no
                toolbar, so the same toggle joins this row there. */}
            {chatVisible && <ChatThemeButton className="ts-watch-mobile-only" />}
            <div className="ts-watch-action-group">
              <a href={externalHref} target="_blank" rel="noopener noreferrer" className="ts-watch-action-group__btn" title={t('watch.externalOnPlatform', { platform: platformLabel })} aria-label={t('watch.externalOnPlatform', { platform: platformLabel })}>
                <Icon name={s.platform} size={20} />
              </a>
              <span className="ts-watch-action-group__sep" aria-hidden />
              <ShareButton
                variant="group"
                title={s.title}
                channelName={s.channel.displayName}
                allowTimestamp={watchShareHonoursTimestamp({ kind: 'stream', status: s.status })}
              />
            </div>
            <WatchQuickActions hasChat={chatVisible} />
          </div>
        </div>

        {/* One quiet line of stream facts; the status pill is its only colour.
            StreamLiveState is the page's single snapshot poller and feeds both
            pills through its events. The viewer pill is mounted for every
            status: it renders null until the poll reports live + viewers,
            which is how it appears when a scheduled stream starts. */}
        <div className="ts-watch-metaline">
          <LiveStatusPill platform={s.platform} videoId={s.platformVideoId} initialStatus={s.status} />
          {/* A stream fact, not a viewer fact: the player stays, since a
              member can still play it. Unavailable takes precedence. */}
          {availabilityTone(s) === 'unavailable' ? (
            <AvailabilityBadge
              tone="unavailable"
              variant="pill"
              label={t('stream.unavailableBadge')}
              hint={t('stream.unavailableHint')}
            />
          ) : availabilityTone(s) === 'members' ? (
            <AvailabilityBadge
              tone="members"
              variant="pill"
              label={t('stream.membersOnlyBadge')}
              hint={t('stream.membersOnlyHint')}
            />
          ) : null}
          <span className="ts-watch-metaline__facts">
            <LiveViewerPill
              platform={s.platform}
              videoId={s.platformVideoId}
              initialViewers={s.concurrentViewers}
              initialStatus={s.status}
            />
            <StreamLiveState
              platform={s.platform}
              videoId={s.platformVideoId}
              className="ts-watch-metaline__time"
              showViewers={false}
              initial={{
                status: s.status,
                concurrentViewers: s.concurrentViewers,
                actualStartAt: toIsoOrNull(s.actualStartAt),
                actualEndAt: toIsoOrNull(s.actualEndAt),
                scheduledStartAt: toIsoOrNull(s.scheduledStartAt),
              }}
            />
            {s.game && (
              <GameChip label={s.game.label} slug={s.game.slug} variant="pill" />
            )}
          </span>
        </div>
        <div className="mw-extra-details ts-watch-extras">
        <div className="mw-discovery">{s.status === 'ended' && (
          <Suspense fallback={null}>
            <NextUpCard
              channelId={s.channel.id}
              excludeStreamId={s.id}
              locale={locale}
            />
          </Suspense>
        )}
        </div>

        {s.platform !== 'youtube' && <Suspense fallback={null}>
          <CollaboratorsRow streamId={s.id} locale={locale} refreshEnabled={collabRefreshEnabled} />
        </Suspense>}

        <Suspense fallback={null}>
          <EventParticipationRow streamId={s.id} locale={locale} />
        </Suspense>

        {s.description && <StreamDescription description={s.description} lang={contentLang} />}
        </div>
        </div>
      </div>

      <aside className="ts-watch-aside">
        <MobileWatchPanel name="chat" locale={locale}>
        {chatVisible && <ChatRestoreBar />}
        {chatVisible && (
          <Chat
            primary={{
              streamId: s.id,
              platform: s.platform,
              videoId: s.platformVideoId,
              channelHandle: s.channelPlatformHandle,
              channelDisplayName: s.channel.displayName,
            }}
            chatMode={chatMode}
            collapsible
          />
        )}
        </MobileWatchPanel>
        <MobileWatchPanel name="monitor" locale={locale}>
        {/* Chat highlights sits in the aside column under the chat embed —
            same column width as the chat, like Holodex's TLdex layout. Below
            the chat (rather than above) so the live chat keeps top placement
            and highlights are scannable supplementary context. Returns null
            when no chat ingest data exists yet. */}
        <Suspense fallback={null}>
          <ChatHighlights
            streamId={s.id}
            platform={s.platform}
            platformVideoId={s.platformVideoId}
            locale={locale}
            streamStatus={s.status}
            actualStartAt={s.actualStartAt}
            actualEndAt={s.actualEndAt}
            monitor={monitor}
            includeCollaborators
            refreshCollaborators={collabRefreshEnabled}
          />
        </Suspense>
        </MobileWatchPanel>
        {/* The <h2> sits OUTSIDE each Suspense boundary so React's streaming
            SSR doesn't emit the heading twice (once in the fallback skeleton,
            once in the resolved content) — the prior shape rendered six h2s
            in the streamed HTML before client swap, which the SEO audit
            flagged. Only the body (list or empty text) is suspended. */}
        {/* Clips of THIS stream. Renders null when there are none, which is
            the common case — the guideline forbids posting a clip until at
            least an hour after the broadcast ends, so a live stream never has
            any. Suspended so it never delays the chat embed. */}
        <MobileWatchPanel name="clips" locale={locale}>
        <Suspense fallback={null}>
          <WatchClips streamId={s.id} locale={locale} />
        </Suspense>
        </MobileWatchPanel>
        <div className="mw-discovery">
        <Suspense fallback={null}>
          <RelatedFromChannel
            locale={locale}
            channelId={s.channel.id}
            excludeStreamId={s.id}
            status="live"
            title={t('watch.relatedLiveTitle')}
            emptyText={t('watch.relatedLiveEmpty')}
            hideWhenEmpty
          />
        </Suspense>
        <Suspense fallback={null}>
          <RelatedFromChannel
            locale={locale}
            channelId={s.channel.id}
            excludeStreamId={s.id}
            status="scheduled"
            title={t('watch.relatedScheduledTitle')}
            emptyText={t('watch.relatedScheduledEmpty')}
            hideWhenEmpty
          />
        </Suspense>
        <section>
          <h2>{t('watch.relatedEndedTitle')}</h2>
          <Suspense fallback={<RelatedSkeleton loadingLabel={t('common.loading')} />}>
            <RelatedFromChannel
              locale={locale}
              channelId={s.channel.id}
              excludeStreamId={s.id}
              status="ended"
              emptyText={t('watch.relatedEndedEmpty')}
            />
          </Suspense>
        </section>
        </div>
      </aside>

      <MobileWatchPanel name="comments" locale={locale}>
        {s.platform === 'youtube' && process.env.YOUTUBE_COMMENTS_ENABLED !== '0' &&
          <YouTubeComments key={s.platformVideoId} videoId={s.platformVideoId} locale={locale} />}
      </MobileWatchPanel>
    </MobileWatchLayout>
    </CollaboratorRefresh>
  );
}

async function RelatedFromChannel({
  locale,
  channelId,
  excludeStreamId,
  status,
  title,
  emptyText,
  hideWhenEmpty = false,
}: {
  locale: Locale;
  channelId: string;
  excludeStreamId: string;
  status: 'live' | 'scheduled' | 'ended';
  title?: string;
  emptyText: string;
  hideWhenEmpty?: boolean;
}) {
  // Bounded like every other read on this page: a stuck pooler yields the
  // section's empty text instead of pinning the response stream (see
  // _slot-deadline.ts).
  const all = await withSlotDeadline(`related:${status}`, [] as StreamCardRow[], () =>
    listChannelStreams(channelId, status, 4),
  );
  const rows = all.filter((x) => x.id !== excludeStreamId).slice(0, 3);
  if (hideWhenEmpty) {
    if (rows.length === 0) return null;
    return (
      <section>
        {title && <h2>{title}</h2>}
        <RelatedSectionBody locale={locale} rows={rows} emptyText={emptyText} />
      </section>
    );
  }
  return <RelatedSectionBody locale={locale} rows={rows} emptyText={emptyText} />;
}

function RelatedSkeleton({ loadingLabel }: { loadingLabel: string }) {
  return (
    <ul className="ts-watch-related" aria-busy="true">
      {/* SR-only loading announcement so screen-reader users hear the
          pending state instead of an empty aria-busy list. */}
      <li className="ts-sr-only" aria-live="polite">
        {loadingLabel}
      </li>
      {Array.from({ length: 3 }, (_, i) => (
        <li key={i} aria-hidden="true">
          <div className="ts-watch-related-thumb ts-skeleton-block" style={{ aspectRatio: '16/9' }} />
          <div className="ts-watch-related-text">
            <div className="ts-skeleton-line ts-skeleton-line--title" />
            <div className="ts-skeleton-line ts-skeleton-line--meta" />
          </div>
        </li>
      ))}
    </ul>
  );
}

function RelatedSectionBody({
  locale,
  rows,
  emptyText,
}: {
  locale: Locale;
  rows: StreamCardRow[];
  emptyText: string;
}) {
  const t = tFor(locale);
  if (rows.length === 0) {
    return <p className="ts-watch-empty">{emptyText}</p>;
  }
  return (
    <ul className="ts-watch-related">
      {rows.map((r) => (
        <li key={r.id}>
          <Link href={`/watch/${r.platform}/${r.platformVideoId}`} prefetch={false}>
            <div className="ts-watch-related-thumb">
              {r.thumbnailUrl && (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={thumbAt(r.thumbnailUrl, 'mq') ?? undefined}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  referrerPolicy="no-referrer"
                />
              )}
              {r.status === 'live' && (
                <span className="ts-watch-related-thumb__live">{t('watch.liveShort')}</span>
              )}
            </div>
            <div className="ts-watch-related-text">
              <div className="ts-watch-related-title">{r.title}</div>
              <div className="ts-watch-related-meta">
                <RelatedMeta row={r} locale={locale} />
              </div>
            </div>
          </Link>
        </li>
      ))}
    </ul>
  );
}

function RelatedMeta({ row, locale }: { row: StreamCardRow; locale: Locale }) {
  const t = tFor(locale);
  if (row.status === 'live' && row.actualStartAt) {
    return (
      <>
        <LocalTime date={row.actualStartAt} mode="time" /> {t('watch.relatedStartedSuffix')}
        {row.concurrentViewers != null && (
          <span data-viewer-count> · {t('watch.viewersShort', { count: formatViewerCount(row.concurrentViewers, locale) })}</span>
        )}
      </>
    );
  }
  if (row.status === 'scheduled' && row.scheduledStartAt) {
    return (
      <>
        {t('watch.relatedScheduledPrefix')} <LocalTime date={row.scheduledStartAt} mode="datetime" />
      </>
    );
  }
  if (row.status === 'ended' && row.actualEndAt) {
    return (
      <>
        <LocalTime date={row.actualEndAt} mode="relative" /> {t('watch.relatedEndedSuffix')}
      </>
    );
  }
  return null;
}

function showChat(platform: 'youtube' | 'twitch', status: 'scheduled' | 'live' | 'ended'): boolean {
  // Both platforms' chat embeds are keyed off identity that exists before
  // go-live (YouTube video id, Twitch channel login), so a scheduled page
  // can already host the iframe. It fills in when the broadcast starts —
  // ChatIframe remounts on the snapshot flip. Ended streams have no
  // embeddable live chat (YouTube's replay endpoint 403s third-party origins).
  if (status === 'ended') return false;
  switch (platform) {
    case 'youtube':
    case 'twitch':
      return true;
    default: {
      const _exhaustive: never = platform;
      return _exhaustive;
    }
  }
}

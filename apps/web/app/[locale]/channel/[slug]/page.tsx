import { Suspense } from 'react';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import ReactDOM from 'react-dom';
import type { Metadata } from 'next';
import { getChannelBySlug, listChannelStreams, listChannelPlatformLinks } from '@/lib/streams/queries';
import { getStreamCollaboratorBriefs } from '@/lib/collaborators/queries';
import { listChannelPlaylists } from '@/lib/channel-playlists/queries';
import { ChannelClipsSection } from './_clips-section';
import '../../clips/clips.css';
import { FavoriteButton } from '@/components/favorite-button';
import { QuickShareButton } from '@/components/quick-share-button';
import { MemberBadges } from '@/components/member-badges';
import { avatarAt } from '@/lib/img';
import { formatBirthday, formatDebutDate, legacyTeamName } from '@/lib/member-meta';
import { ConsolePageShell } from '@/components/console/page-shell';
import { ConsoleGrid } from '@/components/console/grid';
import { HoverableLink } from '@/components/hoverable-link';
import { canonicalCategoryValue } from '@/lib/streams/categories';
import { paletteFor } from '@/components/console/palette';
import { serializeStream } from '@/components/console/types';
import { Icon } from '@/components/console/icon';
import { ExpandableText } from '@/components/expandable-text';
import { LocalTime } from '@/components/local-time';
import { translate, type Locale } from '@/lib/i18n';
import { localeFromParams } from '@/lib/i18n-route';
import {
  SITE_NAME,
  SOCIAL_IMAGE_SIZE,
  getOgLocale,
  getOgLocaleAlternates,
  getRouteAlternates,
  getSiteSocialAlt,
  getSocialImagePath,
  siteUrl,
} from '@/lib/site-meta';
import { channelMetaDescription } from '@/lib/seo-descriptions';
import { LiveHero } from './_live-hero';
import { ChannelScrollReset } from './_scroll-reset';
import { tFor } from '@/lib/i18n-server';

interface PageProps {
  params: Promise<{ slug: string; locale: string }>;
}

// Channel live/upcoming/past buckets are refreshed by StreamStatusRefresh and
// cached at the query layer, so the route shell must stay dynamic.
/**
 * Prerendered per channel and locale, then served from the CDN. See
 * app/[locale]/channels/page.tsx for why `force-static` is stated explicitly
 * rather than inferred, and components/auth/favorites-provider.tsx for how the
 * follow button stays personal on a shared page.
 */
// TEMP-UNCACHE (2026-08-25): serve per-request while the rolling 30-day
// ISR-write quota recovers (~2026-09-20). Revert this commit to re-enable.
export const dynamic = 'force-dynamic';

// See the note on the watch route: cap the blast radius of a server component
// that never settles, so it can't hold a function slot for the platform
// default of 300s.
export const maxDuration = 20;

/**
 * Pick the best OpenGraph image URL for a channel. Twitch returns its
 * default `404_processing_{w}x{h}.png` or `channel-offline-image-{w}x{h}.jpeg`
 * placeholder when the streamer has not uploaded an offline banner — those
 * render as featureless gray rectangles in social cards, so we fall back to
 * the avatar in that case. Exported so `generateMetadata` (owned elsewhere)
 * can call into it.
 */
export function getOgImageForChannel(ch: {
  bannerUrl: string | null;
  avatarUrl: string | null;
}): string | null {
  if (ch.bannerUrl && !isTwitchPlaceholderBanner(ch.bannerUrl)) return ch.bannerUrl;
  return ch.avatarUrl ?? ch.bannerUrl ?? null;
}

function isTwitchPlaceholderBanner(url: string): boolean {
  return /channel-offline-image-\d+x\d+\.(jpe?g|png)$|404_processing_\d+x\d+\.(jpe?g|png)$/i.test(url);
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { slug } = await params;
  const ch = await getChannelBySlug(slug);
  if (!ch) return {};
  const locale = await localeFromParams(params);
  const ogImage = getOgImageForChannel(ch);
  // The title carries what people search alongside a member's name (schedule,
  // archives); the bare name competes with the member's own YouTube and X.
  // The raw bio stays in the ProfilePage JSON-LD, not the snippet.
  const description = channelMetaDescription(locale, ch);
  const alternates = getRouteAlternates(`/channel/${slug}`, locale);
  const socialImage = ogImage ?? getSocialImagePath(locale);
  // The avatar is square: a large card would crop it to 2:1. Banners and the
  // 1200×630 brand card are wide.
  const twitterCard = ogImage !== null && ogImage === ch.avatarUrl ? 'summary' : 'summary_large_image';
  return {
    title: translate(locale, 'channel.metaTitle', { name: ch.displayName }),
    description,
    // Self-canonical per published language (zh-Hant, ja, en) with hreflang;
    // a negotiated unprefixed request canonicalizes to its language's URL.
    alternates,
    openGraph: {
      title: ch.displayName,
      description,
      url: alternates.canonical,
      siteName: SITE_NAME,
      locale: getOgLocale(locale),
      alternateLocale: getOgLocaleAlternates(locale),
      type: 'website',
      images: ogImage
        ? [{ url: ogImage, alt: ch.displayName }]
        : [{ url: socialImage, ...SOCIAL_IMAGE_SIZE, alt: getSiteSocialAlt(locale) }],
    },
    twitter: {
      card: twitterCard,
      title: ch.displayName,
      description,
      images: [socialImage],
    },
  };
}

function buildChannelJsonLd(
  ch: { displayName: string; slug: string; avatarUrl: string | null; description: string | null },
  links: { youtubeUrl: string | null; twitchUrl: string | null; xUrl: string | null; subXUrl: string | null },
  locale: Locale,
): Record<string, unknown> {
  // Same URL as the page's canonical, so structured data and <link
  // rel=canonical> never name different pages.
  const pageUrl = siteUrl(getRouteAlternates(`/channel/${ch.slug}`, locale).canonical);
  const sameAs = [links.youtubeUrl, links.twitchUrl, links.xUrl, links.subXUrl].filter(
    (u): u is string => Boolean(u),
  );
  return {
    '@context': 'https://schema.org',
    '@type': 'ProfilePage',
    url: pageUrl,
    mainEntity: {
      '@type': 'Person',
      name: ch.displayName,
      url: pageUrl,
      image: ch.avatarUrl ?? undefined,
      description: ch.description ?? undefined,
      sameAs: sameAs.length > 0 ? sameAs : undefined,
    },
  };
}

export default async function ChannelPage({ params }: PageProps) {
  const { slug } = await params;
  const ch = await getChannelBySlug(slug);
  if (!ch) notFound();


  const [live, upcoming, past, platformLinks, playlists] = await Promise.all([
    listChannelStreams(ch.id, 'live', 5),
    listChannelStreams(ch.id, 'scheduled', 10),
    // Channel page is a teaser; the archive link goes to the paginated
    // archive. Keep this small to avoid loading dozens of below-the-fold thumbs.
    listChannelStreams(ch.id, 'ended', 12),
    listChannelPlatformLinks(ch.id),
    // Channel-curated YouTube playlists; rendered as a teaser strip below
    // recent streams with a link to the full grid at /playlists.
    listChannelPlaylists(ch.id),
  ]);

  // Bulk-fetch collab partner briefs so the recent-streams teaser cards can
  // render a "コラボ +N" pill with a hover popover (matches the archive page).
  // Only the past bucket needs it — live/upcoming carry their own context via
  // the watch page's chip strip.
  const pastCollabBriefs = past.length > 0
    ? await getStreamCollaboratorBriefs(past.map((s) => s.id))
    : new Map<string, never[]>();
  const liveRows = live.map(serializeStream);
  const upcomingRows = upcoming.map(serializeStream);
  const pastRows = past.map((s) => {
    const briefs = pastCollabBriefs.get(s.id) ?? [];
    return {
      ...serializeStream(s),
      collabCount: briefs.length,
      collabBriefs: briefs,
    };
  });
  const locale = await localeFromParams(params);
  const t = tFor(locale);

  // Prefer the canonical accent color from VSpo member metadata; fall back to
  // the hash-derived palette so unmapped channels still get a stable accent.
  const palette = paletteFor(ch.id);
  const bannerA = ch.accentColor ?? palette.a;
  const bannerB = ch.accentColor ?? palette.b;
  const avatar = avatarAt(ch.avatarUrl, 192);
  // One render clock for every card grid on the page, so their relative times agree.
  const renderedAtMs = Date.now();

  // The channel hero avatar is the LCP candidate on this route. Emit a
  // <link rel="preload" as="image" fetchpriority="high"> so the browser
  // starts the fetch in parallel with HTML parsing instead of waiting until
  // it reaches the <img> tag below.
  if (avatar) {
    ReactDOM.preload(avatar, { as: 'image', fetchPriority: 'high' });
  }

  // Pull the member-meta fact rows out for the head card. All optional —
  // non-VSpo channels render with just the platform / handle / country line.
  const birthday = formatBirthday(ch.birthday, locale);
  const debut = formatDebutDate(ch.debutDate, locale);
  const teamFull = legacyTeamName(ch.legacyTeam);
  const games = ch.signatureGames ?? [];
  const xUrl = ch.xHandle ? `https://x.com/${encodeURIComponent(ch.xHandle)}` : null;
  const subXUrl = ch.subXHandle ? `https://x.com/${encodeURIComponent(ch.subXHandle)}` : null;
  // Most recent past-stream end (or start, if the stream's end timestamp is
  // missing) — surfaces the same "last live" affordance the /channels grid
  // shows on each card. Live channels effectively render "moments ago" via
  // LocalTime's relative mode, which is fine.
  const lastLiveAt = past[0]?.actualEndAt ?? past[0]?.actualStartAt ?? null;
  const hasFacts = Boolean(debut || birthday || teamFull || xUrl || games.length > 0 || lastLiveAt);

  const ytLink = platformLinks.find((p) => p.platform === 'youtube');
  const twLink = platformLinks.find((p) => p.platform === 'twitch');
  const youtubeUrl = ytLink ? `https://www.youtube.com/channel/${encodeURIComponent(ytLink.platformChannelId)}` : null;
  const twitchUrl = twLink
    ? `https://www.twitch.tv/${encodeURIComponent(twLink.platformHandle ?? twLink.platformChannelId)}`
    : null;

  const jsonLd = buildChannelJsonLd(
    { displayName: ch.displayName, slug: ch.slug, avatarUrl: ch.avatarUrl, description: ch.description },
    { youtubeUrl, twitchUrl, xUrl, subXUrl },
    locale,
  );

  // CSS variables that flow down to both banner + head card so chips inside
  // the head card (badges, accents) can pick up the channel's color.
  const accentVars: React.CSSProperties = {
    ['--banner-a' as string]: bannerA,
    ['--banner-b' as string]: bannerB,
  };
  // Banner-only style: when a banner image exists, render it edge-to-edge
  // with no color overlay so the original artwork reads through. Otherwise
  // fall back to the gradient (which the CSS rule's `background:
  // linear-gradient(135deg, --banner-a, --banner-b)` already paints).
  const bannerStyle: React.CSSProperties = ch.bannerUrl
    ? {
        ...accentVars,
        backgroundImage: `url('${ch.bannerUrl}')`,
        backgroundSize: 'cover',
        backgroundPosition: 'center',
      }
    : accentVars;

  return (
    <>
      <ChannelScrollReset slug={slug} />
      {/* JSON-LD ProfilePage → Person. sameAs links the on-platform profiles
          so search engines can stitch this page to the YouTube/Twitch/X
          identities. Escape `<` so a display name or description containing
          `</script>` can't break out of the inline script. */}
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, '\\u003c') }}
      />
      <ConsolePageShell
        active="channels"
        crumb={[
          { label: t('nav.explore'), href: '/' },
          { label: t('nav.channels'), href: '/channels' },
          { label: ch.displayName },
        ]}
        breadcrumbAriaLabel={t('breadcrumb.aria')}
      >
      <div className="ts-chdet-banner" style={bannerStyle}>
        {/* Skip the diagonal-line + radial overlay when we have a real banner
            image — the texture is meant to dress up the bare gradient and
            otherwise just clutters the artwork. */}
        {!ch.bannerUrl && <div className="ts-chdet-banner__noise" />}
      </div>
      <div className="ts-chdet-head" style={accentVars}>
        {avatar ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={avatar}
            alt=""
            className="ts-chdet-head__avatar"
            loading="eager"
            decoding="async"
            fetchPriority="high"
            referrerPolicy="no-referrer"
          />
        ) : (
          <span className="ts-chdet-head__avatar-fallback" aria-hidden>
            {ch.displayName.slice(0, 1)}
          </span>
        )}
        <div className="ts-chdet-head__main">
          <div className="ts-chdet-head__name-row">
            <h1 className="ts-chdet-head__name">{ch.displayName}</h1>
            {ch.fanmark && (
              <span className="ts-chdet-head__fanmark" aria-label={t('channel.fanmark')}>
                {ch.fanmark}
              </span>
            )}
            {liveRows.length > 0 ? (
              <span className="ts-status--live">
                <span className="ts-livedot" style={{ width: 5, height: 5 }} aria-hidden /> {t('channel.liveNow')}
              </span>
            ) : (
              <span className="ts-status--offline">{t('channel.offline')}</span>
            )}
          </div>
          <div className="ts-chdet-head__tag-row">
            <span className="ts-chdet-head__slug">@{ch.slug}</span>
            <MemberBadges
              country={ch.country}
              legacyTeam={ch.legacyTeam}
              ariaLabel={translate(locale, 'member.badgesAria')}
            />
          </div>
          <div className="ts-chdet-head__meta">
            {youtubeUrl && (
              <a
                className="ts-chdet-head__platform ts-chdet-head__platform--youtube"
                href={youtubeUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                <Icon name="youtube" size={14} /> YouTube
              </a>
            )}
            {twitchUrl && (
              <a
                className="ts-chdet-head__platform ts-chdet-head__platform--twitch"
                href={twitchUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                <Icon name="twitch" size={14} /> Twitch
              </a>
            )}
            {xUrl && (
              <a className="ts-chdet-head__handle" href={xUrl} target="_blank" rel="noopener noreferrer">
                <Icon name="xLogo" size={12} /> @{ch.xHandle}
              </a>
            )}
            {subXUrl && (
              <a className="ts-chdet-head__handle" href={subXUrl} target="_blank" rel="noopener noreferrer">
                <Icon name="xLogo" size={12} /> @{ch.subXHandle}
              </a>
            )}
          </div>
          {hasFacts && (
            <dl className="ts-chdet-head__facts">
              {debut && (
                <div>
                  <dt>{t('channel.debut')}</dt>
                  <dd>{debut}</dd>
                </div>
              )}
              {birthday && (
                <div>
                  <dt>{t('channel.birthday')}</dt>
                  <dd>{birthday}</dd>
                </div>
              )}
              {teamFull && (
                <div>
                  <dt>{t('channel.team')}</dt>
                  <dd>{teamFull}</dd>
                </div>
              )}
              {games.length > 0 && (
                <div>
                  <dt>{t('channel.games')}</dt>
                  <dd>
                    {games.map((g) => (
                      <HoverableLink
                        key={g}
                        href={`/streams?member=${encodeURIComponent(ch.slug)}&game=${encodeURIComponent(canonicalCategoryValue(g))}`}
                        prefetch={false}
                        className="ts-chdet-head__game ts-chdet-head__game--link"
                      >
                        {g}
                      </HoverableLink>
                    ))}
                  </dd>
                </div>
              )}
              {lastLiveAt && (
                <div>
                  <dt>{t('channels.lastStream')}</dt>
                  <dd>
                    <LocalTime date={lastLiveAt} mode="relative" />
                  </dd>
                </div>
              )}
            </dl>
          )}
          {ch.description && (
            <ExpandableText text={ch.description} lines={3} className="ts-chdet-head__desc-wrap" />
          )}
        </div>
        <div className="ts-chdet-head__actions">
          <Link
            href={`/channels/chat/${encodeURIComponent(ch.slug)}`}
            prefetch={false}
            className="ts-fav ts-chdet-head__chat-link"
          >
            <Icon name="list" size={14} />
            <span>{t('channels.chatActivityLink')}</span>
          </Link>
          <QuickShareButton title={ch.displayName} />
          <FavoriteButton channelId={ch.id} loginNext={`/channel/${ch.slug}`} />
        </div>
      </div>

      {liveRows[0] && (
        <>
          <div className="ts-section-head">
            <h2 className="ts-section-head__title">{t('channel.liveNow')}</h2>
          </div>
          <LiveHero stream={liveRows[0]} />
          {/* A second simultaneous stream (e.g. YouTube and Twitch, or a
              guest slot) as ordinary live cards under the hero. */}
          {liveRows.length > 1 && (
            <ConsoleGrid variant="live" rows={liveRows.slice(1)} renderedAtMs={renderedAtMs} />
          )}
        </>
      )}

      <div className="ts-section-head">
        <h2 className="ts-section-head__title">{t('channel.upcoming')}</h2>
        {/* Plain <a> (not next/link): schedule.ics is a non-HTML text/calendar
            Route Handler, so it never prefetches and avoids a wasted rsc:1
            cache-bypass fetch on click. */}
        <a
          href={`/channel/${encodeURIComponent(ch.slug)}/schedule.ics`}
          className="ts-section-head__more"
        >
          {t('channel.calendarIcs')}
        </a>
      </div>
      {upcomingRows.length > 0 ? (
        <ConsoleGrid variant="upcoming" rows={upcomingRows} renderedAtMs={renderedAtMs} />
      ) : (
        <div className="ts-cs-empty">{t('channel.emptyUpcoming')}</div>
      )}

      <div className="ts-section-head">
        <h2 className="ts-section-head__title">{t('channel.recentStreams')}</h2>
        {pastRows.length > 0 && (
          <Link
            // One member's archive is the unified /streams page filtered to
            // that member (the old /channel/<slug>/archive 308s there too).
            href={`/streams?member=${encodeURIComponent(ch.slug)}`}
            className="ts-section-head__more"
          >
            {t('channel.archiveLink')} →
          </Link>
        )}
      </div>
      {pastRows.length > 0 ? (
        <ConsoleGrid variant="recent" rows={pastRows} renderedAtMs={renderedAtMs} />
      ) : (
        <div className="ts-cs-empty">{t('channel.archiveEmptyPast')}</div>
      )}

      {/* Clips featuring this talent — includes collab clips where they were
          the guest, not just clips of their own streams. Renders null when
          there are none. */}
      <Suspense fallback={null}>
        <ChannelClipsSection channelId={ch.id} channelSlug={ch.slug} locale={locale} />
      </Suspense>

      {playlists.length > 0 && (
        <>
          <div className="ts-section-head">
            <h2 className="ts-section-head__title">{t('channel.playlists')}</h2>
            <Link href={`/channel/${ch.slug}/playlists`} className="ts-section-head__more">
              {t('channel.playlistsAll')} →
            </Link>
          </div>
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {playlists.slice(0, 6).map((p) => (
              <li key={p.id}>
                <Link
                  href={`/channel/${ch.slug}/playlists/${p.id}`}
                  className="block rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-3 transition-[transform,border-color,box-shadow] duration-200 hover:-translate-y-0.5 hover:border-[var(--ts-accent)] hover:shadow-[var(--ts-shadow-card)]"
                  prefetch={false}
                >
                  <div className="relative">
                    {p.thumbnailUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={p.thumbnailUrl}
                        alt=""
                        className="aspect-video w-full rounded object-cover"
                        loading="lazy"
                        decoding="async"
                        referrerPolicy="no-referrer"
                      />
                    ) : (
                      <div className="aspect-video w-full rounded bg-[hsl(var(--muted))]" />
                    )}
                    <span className="absolute bottom-1 right-1 rounded bg-black/70 px-1.5 py-0.5 font-mono text-xs text-white">
                      {p.itemCount}
                    </span>
                  </div>
                  <p className="mt-2 line-clamp-2 text-sm font-medium">{p.title}</p>
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
      </ConsolePageShell>
    </>
  );
}

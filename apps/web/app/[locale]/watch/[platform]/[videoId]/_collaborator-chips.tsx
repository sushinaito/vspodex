'use client';
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { avatarAt } from '@/lib/img';
import type { StreamCollaboratorRow } from '@/lib/collaborators/types';
import { translate } from '@/lib/i18n';

import type { Locale } from '@/lib/i18n';

interface Props {
  collabs: StreamCollaboratorRow[];
  locale: Locale;
}

/**
 * Split a chip display name on its first parenthetical block so the chip
 * renders the canonical name prominently and the parenthetical metadata
 * (romaji, real name, team affiliation, etc.) as smaller secondary text.
 *
 *   "Zerost (Shotaro Ikeda)"        → { primary: "Zerost", secondary: "Shotaro Ikeda" }
 *   "しゃるる (Syaruru)"              → { primary: "しゃるる", secondary: "Syaruru" }
 *   "k4sen (ZETA DIVISION)"         → { primary: "k4sen", secondary: "ZETA DIVISION" }
 *   "Kohaku Uru"                    → { primary: "Kohaku Uru", secondary: null }
 *
 * Handles both ASCII `(…)` and full-width `（…）` parentheses; matches only
 * once so a name with multiple parens keeps the rest in primary.
 */
function splitChipName(raw: string): {
  primary: string;
  secondary: string | null;
} {
  const m = /^\s*([^(（]+?)\s*[(（]([^)）]+)[)）]\s*$/.exec(raw);
  if (!m || !m[1] || !m[2]) return { primary: raw.trim(), secondary: null };
  return { primary: m[1].trim(), secondary: m[2].trim() };
}

/**
 * First grapheme of the display name for the avatar fallback. CJK / emoji
 * needs Array.from to grab the single visible character; falls back to a
 * neutral glyph when the name is empty for whatever reason.
 */
function avatarInitial(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '？';
  return Array.from(trimmed)[0] ?? '？';
}

export function CollaboratorChips({ collabs, locale }: Props) {
  if (collabs.length === 0) return null;
  const t = (
    key: Parameters<typeof translate>[1],
    values?: Parameters<typeof translate>[2],
  ) => translate(locale, key, values);

  return (
    <div className="ts-watch-collabs">
      <span className="ts-watch-collabs__label">
        {t('watch.collabsFeatLabel')}
      </span>
      <ul className="ts-watch-collabs__list">
        {collabs.map((c, i) => {
          const key = `${c.channel?.id ?? c.external?.id ?? c.rawName}-${i}`;
          const isPending = c.reviewStatus === 'pending';
          // Roster chips show channel identity (display name + avatar)
          // ONLY when approved — a pending row's trigram match may be
          // wrong and we don't want to render an unverified channel
          // identity. External chips reach this code path only when the
          // query already gated them on external_streamer.review_status =
          // 'approved', so they always render identity.
          const isRoster = !isPending && c.channel != null;
          const isExternal = c.external != null;
          const display = isRoster
            ? c.channel!.displayName
            : isExternal
              ? c.external!.displayName || c.rawName
              : c.rawName;
          const avatar = isRoster
            ? avatarAt(c.channel!.avatarUrl, 48)
            : isExternal
              ? c.external!.avatarUrl // already an absolute URL; admin-supplied
              : null;
          const matched = isRoster || isExternal;
          // Roster partner: from event-grouped co-POV stream.
          // External partner: from the talent's active temp watch page
          // (external_stream). Both render with the same LIVE/SOON/VOD
          // badge — the user shouldn't be able to tell external from
          // roster from the chip's UI affordances.
          const partner = isPending
            ? null
            : isExternal
              ? c.external!.activeStream
                ? {
                    platform: c.external!.activeStream.platform,
                    platformVideoId: c.external!.activeStream.platformVideoId,
                    status: c.external!.activeStream.status,
                    liveVerified: c.external!.activeStream.liveVerified ?? false,
                    verifiedUntil: c.external!.activeStream.verifiedUntil,
                  }
                : null
              : c.relatedStream;
          // Roster links: partner's stream > channel page > none.
          // External links: temp watch page (internal) > channel_url (off-site).
          // Pending rows never link.
          const permanent = c.external?.permanentPlatform;
          const href = permanent
            ? `/${locale}/live/external/${c.external!.id}/${permanent}`
            : isPending
            ? null
            : partner
              ? `/watch/${partner.platform}/${encodeURIComponent(partner.platformVideoId)}`
              : isExternal
                ? c.external!.channelUrl
                : isRoster
                  ? `/channel/${c.channel!.slug}`
                  : null;
          // External chips with an active temp page route INTERNALLY; the
          // off-site `<a target="_blank">` form only applies when the chip
          // is falling back to channelUrl.
          const externalUsesInternalLink = isExternal && (partner != null || !!permanent);

          const { primary, secondary } = splitChipName(display);
          // The badge and accent name the platform the chip LINKS TO: the
          // permanent destination or temp page when one exists (a YouTube-primary talent
          // live on Twitch shows "TT"), else the identity's primary platform
          // for the off-site fallback.
          const externalBadgePlatform = isExternal
            ? (permanent ?? partner?.platform ?? c.external!.platform)
            : null;
          // Platform attribute drives the CSS-side left accent — youtube gets
          // a subtle red stripe, twitch a subtle purple stripe, roster chips
          // (`channel.accentColor` is per-talent so we lean on the existing
          // background hover) get nothing.
          const platformAttr = isExternal
            ? (externalBadgePlatform ?? 'external')
            : isRoster
              ? 'roster'
              : 'pending';

          const inner = (
            <>
              {avatar ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={avatar}
                  alt=""
                  className="ts-watch-collabs__avatar"
                  loading="lazy"
                  decoding="async"
                  referrerPolicy="no-referrer"
                />
              ) : matched ? (
                // Initial-fallback avatar — keeps the chip's visual rhythm
                // consistent (every chip has an anchor on the left) when the
                // admin hasn't supplied an avatar URL yet. Skipped on pending
                // chips (they're text-only by design).
                <span
                  className="ts-watch-collabs__avatar ts-watch-collabs__avatar--fallback"
                  aria-hidden="true"
                >
                  {avatarInitial(primary)}
                </span>
              ) : null}
              <span className="ts-watch-collabs__name">
                <span className="ts-watch-collabs__name-primary">
                  {primary}
                </span>
                {secondary && (
                  <span className="ts-watch-collabs__name-secondary">
                    {secondary}
                  </span>
                )}
              </span>
              {partner && <PartnerBadge status={partner.status} t={t} liveVerified={isExternal ? c.external!.activeStream?.liveVerified ?? false : true} verifiedUntil={isExternal ? c.external!.activeStream?.verifiedUntil : undefined} />}
              {externalBadgePlatform && (
                <span
                  className={`ts-watch-collabs__external-badge ts-watch-collabs__external-badge--${externalBadgePlatform}`}
                  aria-label={t('watch.collabExternalChannelAria', {
                    platform: externalBadgePlatform,
                  })}
                  title={t('watch.collabExternalChannelTitle')}
                >
                  {externalBadgePlatform === 'youtube'
                    ? 'YT'
                    : externalBadgePlatform === 'twitch'
                      ? 'TT'
                      : externalBadgePlatform.slice(0, 2).toUpperCase()}
                </span>
              )}
              {isPending && (
                <span
                  className="ts-watch-collabs__hint"
                  title={t('watch.collabPendingHint')}
                >
                  ?
                </span>
              )}
            </>
          );

          return (
            <li
              key={key}
              data-platform={platformAttr}
              className={`ts-watch-collabs__item${matched ? '' : ' is-unmatched'}${
                partner ? ' has-partner' : ''
              }${isPending ? ' is-pending' : ''}${isExternal ? ' is-external' : ''}`}
            >
              {href ? (
                isExternal && !externalUsesInternalLink ? (
                  <a
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                    className="ts-watch-collabs__link"
                  >
                    {inner}
                  </a>
                ) : (
                  <Link
                    href={href}
                    prefetch={false}
                    className="ts-watch-collabs__link"
                  >
                    {inner}
                  </Link>
                )
              ) : (
                <span className="ts-watch-collabs__plain">{inner}</span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function PartnerBadge({
  status,
  t,
  liveVerified = true,
  verifiedUntil,
}: {
  status: 'live' | 'scheduled' | 'ended';
  liveVerified?: boolean;
  verifiedUntil?: string | null;
  t: (
    key: Parameters<typeof translate>[1],
    values?: Parameters<typeof translate>[2],
  ) => string;
}) {
  const [expiredUntil, setExpiredUntil] = useState<string | null>(null);
  useEffect(() => {
    if (status !== 'live' || !verifiedUntil) return;
    const remaining = Date.parse(verifiedUntil) - Date.now();
    const timer = setTimeout(() => setExpiredUntil(verifiedUntil), Math.max(0, remaining));
    return () => clearTimeout(timer);
  }, [status, verifiedUntil]);
  const shownStatus = status === 'live' && (!liveVerified || (!!verifiedUntil && expiredUntil === verifiedUntil)) ? 'unknown' : status;
  const label = shownStatus === 'unknown' ? t('watch.partnerBadgeUnknown') :
    shownStatus === 'live'
      ? t('watch.partnerBadgeLive')
      : shownStatus === 'scheduled'
        ? t('watch.partnerBadgeSoon')
        : t('watch.partnerBadgeVod');
  return (
    <span
      className={`ts-watch-collabs__partner-badge ts-watch-collabs__partner-badge--${shownStatus}`}
      aria-label={t('watch.partnerBadgeAria', { label })}
    >
      {label}
    </span>
  );
}

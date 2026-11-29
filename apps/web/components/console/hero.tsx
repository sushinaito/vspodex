'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { CollabPill } from './collab-pill';
import { Icon, LiveDot } from './icon';
import { formatMinutesLabel } from './localized-format';
import { accentFor } from './palette';
import { usePlaylist } from './queue-provider';
import { StreamPlaylistPicker } from './stream-playlist-picker';
import { toPlaylistItem, formatCountFull, type ConsoleStreamRow } from './types';
import { useViewer } from '@/components/auth/viewer-provider';
import { SlotNumber } from '@/components/slot-number';
import { useI18n } from '@/components/i18n-provider';
import { GameChip } from '@/components/game-chip';
import { HoverableLink } from '@/components/hoverable-link';
import { LocalTime } from '@/components/local-time';
import { MembersOnlyBadge } from '@/components/members-only-badge';
import { avatarAt, thumbAt } from '@/lib/img';
import { platformLabel as platformLabelFor } from '@/lib/platform-links';

/** 1×1 transparent GIF. Used to give phones a no-op <source> for the hero
 *  thumbnail — see the <picture> below. */
const BLANK_PIXEL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

interface Props {
  stream: ConsoleStreamRow;
}

/**
 * Featured top live stream — big thumbnail + metadata + playlist/watch CTAs.
 * Desktop-first; collapses to single column on narrow screens. Hidden below
 * 640px, where the feed shows this stream as an ordinary card instead.
 */
export function ConsoleHero({ stream }: Props) {
  const { t } = useI18n();
  const { canSave, isSaved } = usePlaylist();
  const saved = canSave && isSaved(stream.id);
  const { ready: viewerReady } = useViewer();
  const signedOut = viewerReady && !canSave;
  const router = useRouter();
  const [pickerOpen, setPickerOpen] = useState(false);
  const queueBtnRef = useRef<HTMLButtonElement | null>(null);
  const accent = accentFor(stream.channel);
  const watchHref = `/watch/${stream.platform}/${stream.platformVideoId}`;
  const channelHref = `/channel/${stream.channel.slug}`;
  // Hero is the featured live card — renders ~360 CSS px on desktop, full-width
  // on mobile. sd (640) only just covers 2× DPR and goes soft on 3× phones.
  // maxres (1280) is reliably published for live streams (verified empirically)
  // and ships from the same i.ytimg.com CDN with no Vercel optimization cost.
  const thumb = thumbAt(stream.thumbnailUrl, 'maxres');
  const avatar = avatarAt(stream.channel.avatarUrl, 64);
  const platformLabel = platformLabelFor(stream.platform);
  return (
    <div
      className="ts-cs-hero"
      style={{ ['--row-accent' as string]: accent }}
    >
      <div className="ts-cs-hero__media-wrap">
        <HoverableLink
          href={watchHref}
          prefetch={false}
          className="ts-cs-hero__media"
          // Same as the cards: the overlay's tooltip never shows, so the hint
          // rides on the link's name.
          aria-label={stream.isMembersOnly === true ? `${stream.title} (${t('stream.membersOnlyHint')})` : stream.title}
        >
          {thumb ? (
            <picture>
              {/*
                The hero is display:none below 640px — phones get this same stream
                as an ordinary feed card instead. Without this <source>, they would
                still download the 1280px maxres thumbnail for an element that is
                never painted, since `loading="eager"` fetches regardless of an
                ancestor's display:none. Pointing the mobile source at a 1×1 GIF
                costs no request there while desktop keeps its eager LCP image.
              */}
              <source media="(max-width: 639.98px)" srcSet={BLANK_PIXEL} />
              <img
                src={thumb}
                alt={stream.title}
                loading="eager"
                decoding="async"
                referrerPolicy="no-referrer"
              />
            </picture>
          ) : null}
        </HoverableLink>
        {/* Outside the media link: the game chip is a link of its own. */}
        <div className="ts-cs-hero__media-overlay">
          <span className="ts-cs-hero__media-tags">
            <span className="ts-status--live">
              <LiveDot size={5} /> {t('nav.liveShort')}
            </span>
            {/* The home feed leads with a non-members live when it has one,
                so this shows only when every live is members-only. */}
            {stream.isMembersOnly === true && (
              <MembersOnlyBadge
                variant="card"
                label={t('stream.membersOnlyBadge')}
                hint={t('stream.membersOnlyHint')}
              />
            )}
            {stream.game && (
              <GameChip label={stream.game.label} slug={stream.game.slug} variant="card" tab="live" />
            )}
          </span>
          <span className={`ts-cs-row__platform ts-cs-row__platform--${stream.platform}`}>
            <Icon name={stream.platform} size={13} />
          </span>
        </div>
      </div>
      <div className="ts-cs-hero__body">
        <div className="ts-cs-hero__eyebrow">
          <span>{t('stream.featuredLive')}</span>
          {stream.actualStartAt && (
            <span style={{ color: 'var(--ts-ink-mute-text)', fontFamily: 'var(--font-mono)' }}>
              {t('stream.startedAt')} <LocalTime date={stream.actualStartAt} mode="time" />
            </span>
          )}
        </div>
        <HoverableLink href={watchHref} prefetch={false} className="ts-cs-hero__title-link">
          <h2 className="ts-cs-hero__title">{stream.title}</h2>
        </HoverableLink>
        <div className="ts-cs-hero__chan-row">
          <HoverableLink href={channelHref} prefetch={false} className="ts-cs-hero__chan">
            {avatar ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={avatar}
                alt=""
                className="ts-cs-hero__chan-avatar"
                loading="lazy"
                decoding="async"
                referrerPolicy="no-referrer"
              />
            ) : (
              <span className="ts-cs-hero__chan-avatar-fallback" aria-hidden>
                {stream.channel.displayName.slice(0, 1)}
              </span>
            )}
            <span className="ts-cs-hero__chan-name">{stream.channel.displayName}</span>
            <span className="ts-cs-hero__chan-platform">· {platformLabel}</span>
          </HoverableLink>
          {stream.collabCount != null && stream.collabCount > 0 && (
            <CollabPill
              count={stream.collabCount}
              briefs={stream.collabBriefs}
              className="ts-cs-hero__collab"
            />
          )}
        </div>
        <div className="ts-cs-hero__metrics">
          {stream.concurrentViewers != null && (
            <div className="ts-cs-hero__metric" data-viewer-count>
              <div className="ts-cs-hero__metric-num">
                <SlotNumber
                  value={stream.concurrentViewers}
                  label={formatCountFull(stream.concurrentViewers)}
                />
              </div>
              <div className="ts-cs-hero__metric-lbl">{t('stream.concurrentViewersLabel')}</div>
            </div>
          )}
          {stream.actualStartAt && (
            <div className="ts-cs-hero__metric">
              <div className="ts-cs-hero__metric-num">
                <ElapsedMinutes from={stream.actualStartAt} />
              </div>
              <div className="ts-cs-hero__metric-lbl">{t('stream.startedLabel')}</div>
            </div>
          )}
        </div>
        <div className="ts-cs-hero__cta">
          <HoverableLink href={watchHref} prefetch={false} className="ts-btn ts-btn--primary">
            <Icon name="play" size={11} /> {t('stream.watchNow')}
          </HoverableLink>
          <button
            ref={queueBtnRef}
            type="button"
            onClick={() => {
              if (canSave) setPickerOpen((open) => !open);
              // Signed out, the button goes to log in and comes back, like the
              // card menu; a disabled button explained nothing on touch.
              else if (signedOut) {
                router.push(`/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
              }
            }}
            // Only until the session read settles.
            disabled={!canSave && !signedOut}
            className={`ts-btn ts-btn--ghost ts-cs-row__queue-btn${saved ? ' is-on' : ''}`}
            title={canSave ? t('stream.addToPlaylist') : t('stream.loginToAddToPlaylist')}
          >
            <Icon name={saved ? 'check' : 'plus'} size={12} />
            {canSave ? (saved ? t('stream.savedToPlaylist') : t('stream.addToPlaylist')) : t('stream.loginToUse')}
          </button>
        </div>
      </div>
      {pickerOpen && (
        <StreamPlaylistPicker
          stream={toPlaylistItem(stream)}
          anchor={queueBtnRef.current}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  );
}

function ElapsedMinutes({ from }: { from: string }) {
  const { t } = useI18n();
  // Re-render on mount and then every minute. A render-time Date.now() was
  // fine while the home feed rendered per request, but the feed is
  // prerendered now: the baked "5 min" no longer matches the client's
  // "13 min" at hydration, and React #418 throws away the server HTML and
  // re-renders the whole root. suppressHydrationWarning keeps the baked text
  // through hydration; the mount tick corrects it a frame later, and the
  // interval keeps it honest while the tab stays open (which the old
  // version never did — it froze at its render value).
  const [, setTick] = useState(0);
  useEffect(() => {
    setTick((n) => n + 1);
    const id = window.setInterval(() => setTick((n) => n + 1), 60_000);
    return () => window.clearInterval(id);
  }, []);
  const minutes = Math.max(0, Math.round((Date.now() - new Date(from).getTime()) / 60_000));
  return <span suppressHydrationWarning>{formatMinutesLabel(t, minutes)}</span>;
}

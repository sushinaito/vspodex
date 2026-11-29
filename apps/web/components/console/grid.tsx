'use client';

import { useEffect, useRef, useState } from 'react';
import { CollabPill } from './collab-pill';
import { Icon, LiveDot } from './icon';
import { accentFor } from './palette';
import { usePlaylist } from './queue-provider';
import { StreamCardMenu } from './stream-card-menu';
import { StreamPlaylistPicker } from './stream-playlist-picker';
import {
  toPlaylistItem,
  formatCount,
  formatLiveDuration,
  formatYoutubeDuration,
  minutesBetween,
  type ConsoleStreamRow,
  type ConsoleRowVariant,
} from './types';
import { useDisplayClock } from '@/components/console/use-display-clock';
import { SubtitleWorkingIcon } from '@/components/subtitle-working-icon';
import { useFavorites } from '@/components/auth/favorites-provider';
import { useViewer } from '@/components/auth/viewer-provider';
import { useI18n } from '@/components/i18n-provider';
import { GameChip } from '@/components/game-chip';
import { HoverableLink } from '@/components/hoverable-link';
import { LocalTime } from '@/components/local-time';
import { AvailabilityBadge, availabilityTone } from '@/components/members-only-badge';
import { SlotLabel } from '@/components/slot-label';
import { SlotNumber } from '@/components/slot-number';
import { avatarAt, thumbAt } from '@/lib/img';
import {
  deriveStreamDisplayState,
  streamsTabFor,
  type StreamDisplayState,
} from '@/lib/streams/display-state';
import type { TranslationKey } from '@/lib/i18n';
import { platformLabel as platformLabelFor } from '@/lib/platform-links';

interface CardProps {
  stream: ConsoleStreamRow;
  variant: ConsoleRowVariant;
  /** Extra class on the card root. Used for the mobile-only lead card. */
  className?: string;
  /** Clock for time-derived display state — see {@link useDisplayClock}. */
  nowMs?: number;
  /** Light this card up when the viewer follows its channel — see {@link GridProps.markFollowed}. */
  markFollowed?: boolean;
}

function ConsoleCard({ stream, variant, className, nowMs, markFollowed }: CardProps) {
  const { t, locale } = useI18n();
  const { canSave, isSaved } = usePlaylist();
  const { ready: viewerReady } = useViewer();
  const signedOut = viewerReady && !canSave;
  const { favoriteIds } = useFavorites();
  const showSubtitledBadge =
    (locale === 'zh-Hant' || locale === 'zh-Hans') && stream.hasSubtitles === true && !stream.subtitlePublishedAt;
  // Same slot, earlier lifecycle stage: the pipeline is working on this
  // stream's track. Mutually exclusive with the badge (badge wins).
  const showSubtitlePendingBadge =
    (locale === 'zh-Hant' || locale === 'zh-Hans') &&
    !showSubtitledBadge &&
    stream.hasSubtitlesPending === true;
  const saved = canSave && isSaved(stream.id);
  const [pickerOpen, setPickerOpen] = useState(false);
  const queueBtnRef = useRef<HTMLButtonElement | null>(null);
  const accent = accentFor(stream.channel);
  const watchHref = `/watch/${stream.platform}/${stream.platformVideoId}`;
  const channelHref = `/channel/${stream.channel.slug}`;
  const avatar = avatarAt(stream.channel.avatarUrl, 64);
  // Past-stream cards are typically below the fold and aren't the primary
  // content — pull the smaller `hq` variant so the channel page doesn't fan
  // out a dozen 50KB thumbnails before paint.
  // An archive made private or removed has no thumbnail left on YouTube's CDN
  // (it 404s), so the placeholder says why instead.
  const tone = availabilityTone(stream);
  const thumb = tone === 'unavailable' ? null : thumbAt(stream.thumbnailUrl, variant === 'recent' ? 'hq' : 'sd');
  const displayState = deriveStreamDisplayState(stream, nowMs);
  const isLive = displayState === 'live';
  const isPast = variant === 'recent';
  // Empty on the server and for anonymous viewers, so the CDN-cached HTML is
  // the unlit one for everybody and the glow lights up after hydration. That
  // is also why this can't be a server-side class: see <HomeFeed>'s note.
  const followed = markFollowed === true && favoriteIds.has(stream.channel.id);
  const toneHint = tone === 'unavailable' ? t('stream.unavailableHint') : tone === 'members' ? t('stream.membersOnlyHint') : null;

  return (
    <div
      className={`ts-cs-card${isLive ? ' is-live' : ''}${followed ? ' is-followed' : ''}${saved ? ' is-queued' : ''}${className ? ` ${className}` : ''}`}
      style={{ ['--row-accent' as string]: accent }}
    >
      <HoverableLink
        href={watchHref}
        prefetch={false}
        className="ts-cs-card__thumb"
        // The tag overlay ignores the pointer, so its tooltip never shows;
        // the hint rides on the link's name instead.
        aria-label={toneHint ? `${stream.title} (${toneHint})` : stream.title}
      >
        {thumb ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={thumb}
            alt={stream.title}
            loading="lazy"
            decoding="async"
            fetchPriority={isPast ? 'low' : 'auto'}
            referrerPolicy="no-referrer"
          />
        ) : (
          <span className="ts-cs-card__thumb-empty" aria-hidden>
            {tone === 'unavailable' ? t('stream.unavailableHint') : t('stream.noThumbnail')}
          </span>
        )}
        <span
          className={`ts-cs-card__platform ts-cs-card__platform--${stream.platform}`}
          title={platformLabelFor(stream.platform)}
        >
          <Icon name={stream.platform} size={11} />
        </span>
        {variant === 'upcoming' && stream.scheduledStartAt && (
          <span className="ts-cs-card__time">
            <LocalTime date={stream.scheduledStartAt} mode="datetime" />
          </span>
        )}
        {isLive && stream.actualStartAt && (
          <span className="ts-cs-card__duration ts-cs-card__duration--live">
            <LiveTicker startISO={stream.actualStartAt} />
          </span>
        )}
        {variant === 'recent' && stream.actualStartAt && stream.actualEndAt && (
          <span className="ts-cs-card__duration">
            {formatYoutubeDuration(minutesBetween(stream.actualStartAt, stream.actualEndAt))}
          </span>
        )}
      </HoverableLink>
      {/*
        Status badge + game chip, laid over the thumbnail's top-left. Outside
        the thumbnail link because the chip is a link of its own (nested
        interactive content is invalid HTML); the overlay ignores the pointer
        so clicks on the badge still fall through to the thumbnail.
      */}
      <div className="ts-cs-card__tags">
        <CardBadge state={displayState} />
        {tone && (
          <AvailabilityBadge
            tone={tone}
            variant="card"
            label={t(tone === 'unavailable' ? 'stream.unavailableBadge' : 'stream.membersOnlyBadge')}
            hint={toneHint ?? undefined}
          />
        )}
        {stream.game && (
          <GameChip
            label={stream.game.label}
            slug={stream.game.slug}
            variant="card"
            tab={streamsTabFor(displayState)}
          />
        )}
      </div>
      <div className="ts-cs-card__body">
        {/*
          The avatar links to the channel, matching the channel-name link below
          it (and the hero card, which wraps avatar + name in one link — not
          possible here since the two sit in different containers).

          Hidden from assistive tech and skipped in the tab order on purpose:
          the channel name beside it already links to the same place, so an
          exposed second link would mean a duplicate tab stop and an
          accessible-name-less link announced to screen readers. This one exists
          to widen the pointer target.
        */}
        <HoverableLink
          href={channelHref}
          prefetch={false}
          className="ts-cs-card__avatar-link"
          aria-hidden
          tabIndex={-1}
        >
          {avatar ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={avatar}
              alt=""
              className="ts-cs-card__avatar"
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
            />
          ) : (
            <span className="ts-cs-card__avatar-fallback" aria-hidden>
              {stream.channel.displayName.slice(0, 1)}
            </span>
          )}
        </HoverableLink>
        <div className="ts-cs-card__text">
          <HoverableLink href={watchHref} prefetch={false} className="ts-cs-card__title-link">
            <div className="ts-cs-card__title" title={stream.title}>
              {stream.title}
            </div>
          </HoverableLink>
          <div className="ts-cs-card__meta">
            <div className="ts-cs-card__metaline">
              <HoverableLink href={channelHref} prefetch={false} className="ts-cs-card__channel">
                {stream.channel.displayName}
              </HoverableLink>
              {stream.collabCount != null && stream.collabCount > 0 && (
                <CollabPill
                  count={stream.collabCount}
                  briefs={stream.collabBriefs}
                  className="ts-cs-card__collab"
                />
              )}
              {showSubtitledBadge && (
                <span className="ts-card-subbadge">{t('stream.subtitledBadge')}</span>
              )}
              {showSubtitlePendingBadge && (
                <span className="ts-card-subbadge ts-card-subbadge--pending">
                  <SubtitleWorkingIcon />
                  {t('stream.subtitlePendingBadge')}
                </span>
              )}
            </div>
            <CardTime stream={stream} variant={variant} nowMs={nowMs} />
            {stream.subtitlePublishedAt ? <span className="ts-cs-card__translation">
              {t('subtitles.published')} · <LocalTime date={stream.subtitlePublishedAt} mode="relative" />
            </span> : null}
          </div>
        </div>
        <StreamCardMenu
          stream={stream}
          triggerRef={queueBtnRef}
          signedOut={signedOut}
          canSave={canSave}
          saved={saved}
          onAddToPlaylist={() => setPickerOpen(true)}
        />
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

function CardTime({
  stream,
  variant,
  nowMs,
}: {
  stream: ConsoleStreamRow;
  variant: ConsoleRowVariant;
  nowMs?: number;
}) {
  const { t } = useI18n();
  const displayState = deriveStreamDisplayState(stream, nowMs);
  if (displayState === 'live' && stream.concurrentViewers != null) {
    // Split the localized phrase on a sentinel-substituted placeholder so only
    // the number rolls; the words around it ("watching", "同時觀看", …) stay put.
    const [prefix, suffix] = t('stream.concurrentViewers', { count: '\u0000' }).split('\u0000');
    return (
      <span className="ts-cs-card__metaitem" data-viewer-count>
        {prefix}
        <SlotNumber
          value={stream.concurrentViewers}
          label={formatCount(stream.concurrentViewers)}
        />
        {suffix}
      </span>
    );
  }
  if (displayState === 'starting-soon' && stream.scheduledStartAt) {
    return (
      <span className="ts-cs-card__metaitem">
        <LocalTime date={stream.scheduledStartAt} mode="relative" />
      </span>
    );
  }
  if (displayState === 'waiting' && stream.scheduledStartAt) {
    return (
      <span className="ts-cs-card__metaitem">
        {t('stream.scheduledOriginally')} <LocalTime date={stream.scheduledStartAt} mode="time" /> · {t('stream.waitingNow')}
      </span>
    );
  }
  if (variant === 'upcoming' && stream.scheduledStartAt) {
    return (
      <span className="ts-cs-card__metaitem">
        <LocalTime date={stream.scheduledStartAt} mode="relative" />
      </span>
    );
  }
  if (variant === 'recent' && stream.actualEndAt) {
    return (
      <span className="ts-cs-card__metaitem">
        <LocalTime date={stream.actualEndAt} mode="auto" /> {t('stream.endedSuffix')}
      </span>
    );
  }
  return null;
}

const BADGE_CLASS: Record<StreamDisplayState, string> = {
  live: 'ts-cs-card__badge--live',
  'starting-soon': 'ts-cs-card__badge--starting-soon',
  waiting: 'ts-cs-card__badge--waiting',
  scheduled: 'ts-cs-card__badge--upcoming',
  ended: 'ts-cs-card__badge--ended',
};

const BADGE_LABEL_KEY: Record<StreamDisplayState, TranslationKey> = {
  live: 'nav.liveShort',
  'starting-soon': 'stream.startingSoon',
  waiting: 'stream.waitingForStreamer',
  scheduled: 'stream.scheduled',
  ended: 'stream.ended',
};

/**
 * Thumbnail status badge. Cards sit in a feed that `AutoRefresh` re-renders
 * every 30s, so this label genuinely changes under the reader — scheduled →
 * starting soon → live → ended — and rolls between states instead of swapping.
 *
 * One wrapper + one {@link SlotLabel} across all five states, rather than the
 * switch-per-state this replaced: the label element has to survive the
 * transition for there to be anything to animate, and a switch returning a
 * different span per case unmounts one and mounts another.
 *
 * The state colour class stays on the wrapper and never moves onto the
 * SlotLabel element — slot-text marks the element it owns with its own class,
 * and React re-setting className on a state change would clobber that marker
 * and break the glyph clipping.
 */
function CardBadge({ state }: { state: StreamDisplayState }) {
  const { t } = useI18n();
  return (
    <span className={`ts-cs-card__badge ${BADGE_CLASS[state]}`}>
      {state === 'live' && (
        <>
          <LiveDot size={5} />{' '}
        </>
      )}
      <SlotLabel text={t(BADGE_LABEL_KEY[state])} />
    </span>
  );
}

/**
 * Live elapsed-time ticker for the card thumbnail's bottom-right slot.
 * Recomputes from `Date.now()` once a second so the badge keeps moving
 * without waiting on the feed-level `router.refresh()` (every 60s).
 */
function LiveTicker({ startISO }: { startISO: string }) {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  if (now == null) return null;
  const sec = Math.max(0, Math.floor((now - new Date(startISO).getTime()) / 1000));
  return <>{formatLiveDuration(sec)}</>;
}

interface GridProps {
  variant: ConsoleRowVariant;
  rows: ConsoleStreamRow[];
  /**
   * Stream that renders as the hero above the feed on wider screens. Passed
   * here so phones (<640px, where the hero is hidden) still show it — as an
   * ordinary card in its natural first position, indistinguishable from the
   * rest of the feed.
   */
  mobileLeadRow?: ConsoleStreamRow | null;
  /**
   * Server render timestamp, REQUIRED from any prerendered page. Seeds the
   * grid's display clock so hydration reproduces the baked badges exactly —
   * see {@link useDisplayClock}. Dynamic pages may omit it.
   */
  renderedAtMs?: number;
  /**
   * Ring the cards whose channel this viewer follows.
   *
   * Opt-in, and today only the home feed's LIVE grid asks for it — that is
   * the grid the retired 追蹤頻道 rail used to answer for ("which of my
   * follows are on right now"). Two grids deliberately don't: a channel page,
   * where every card is the same channel, and /favorites, where every card is
   * followed — a mark that is always on marks nothing.
   */
  markFollowed?: boolean;
}

export function ConsoleGrid({ variant, rows, mobileLeadRow, renderedAtMs, markFollowed }: GridProps) {
  const { t } = useI18n();
  // One clock for the whole grid (not per card): every badge flips on the
  // same tick, and a 20-card feed runs one interval instead of twenty.
  const nowMs = useDisplayClock(renderedAtMs);
  if (rows.length === 0 && !mobileLeadRow) {
    return <div className="ts-cs-empty">{t('stream.noMatches')}</div>;
  }
  return (
    <div className="ts-cs-grid">
      {/* The featured stream, folded back into the feed as an ordinary card on
          phones (hidden at ≥640px, where the hero above renders instead). It
          lives inside THIS grid container rather than a wrapper of its own so
          it shares the same track sizing and row gap — a sibling container
          would leave a seam and could strand it on a row by itself. */}
      {mobileLeadRow && (
        <ConsoleCard
          key={mobileLeadRow.id}
          stream={mobileLeadRow}
          variant={variant}
          className="ts-cs-card--mobile-lead"
          nowMs={nowMs}
          markFollowed={markFollowed}
        />
      )}
      {rows.map((s) => (
        <ConsoleCard key={s.id} stream={s} variant={variant} nowMs={nowMs} markFollowed={markFollowed} />
      ))}
    </div>
  );
}

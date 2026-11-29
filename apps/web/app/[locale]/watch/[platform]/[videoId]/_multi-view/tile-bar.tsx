'use client';

import type { ReactNode } from 'react';
import { useI18n } from '@/components/i18n-provider';
import { FullscreenButton } from './layout-controls';

interface Props {
  name: string;
  isHero: boolean;
  isMuted: boolean;
  isChat: boolean;
  showMute: boolean;
  canPromote: boolean;
  onPromote: () => void;
  onToggleMute: () => void;
  onRemove?: () => void;
  /** Extra control, e.g. the main tile's "show header" while it is hidden. */
  extra?: ReactNode;
}

/**
 * Controls below a multi-view tile. Clicks on the YouTube/Twitch iframe
 * never reach us, so promote/mute live on this bar instead of the video.
 */
export function MultiViewTileBar({
  name,
  isHero,
  isMuted,
  isChat,
  showMute,
  canPromote,
  onPromote,
  onToggleMute,
  onRemove,
  extra,
}: Props) {
  const { t } = useI18n();
  const muteLabel = isMuted ? t('watch.multiViewUnmute') : t('watch.multiViewMute');

  return (
    <div className={`ts-mv-tile__bar${isHero ? ' is-hero' : ''}`}>
      <span className="ts-mv-tile__grip" aria-hidden>
        <GripIcon />
      </span>
      <button
        type="button"
        className="ts-mv-tile__focus"
        onClick={onPromote}
        disabled={!canPromote}
        title={canPromote ? t('watch.multiViewPromote') : undefined}
        aria-label={
          canPromote
            ? t('watch.multiViewPromoteAria', { name })
            : t('watch.multiViewHeroAria', { name })
        }
      >
        {isHero && <span className="ts-mv-tile__hero-badge">{t('watch.multiViewHeroBadge')}</span>}
        <span className="ts-mv-tile__name">
          {name}
          {isChat ? ` · ${t('watch.chatLabel')}` : ''}
        </span>
      </button>
      {extra}
      <FullscreenButton />
      {showMute ? (
        <button
          type="button"
          className={`ts-mv-tile__mute${isMuted ? ' is-muted' : ''}`}
          onClick={onToggleMute}
          aria-pressed={!isMuted}
          aria-label={muteLabel}
          title={muteLabel}
        >
          {isMuted ? <MutedIcon /> : <SpeakerIcon />}
        </button>
      ) : null}
      {onRemove && (
        <button
          type="button"
          className="ts-mv-tile__close"
          aria-label={t(isChat ? 'watch.removeChatWindow' : 'watch.removeWindow')}
          onClick={onRemove}
        >
          ×
        </button>
      )}
    </div>
  );
}

/** Drag affordance. The bar is the grab handle: a drag cannot start over the
    player itself, which is a cross-origin iframe. */
function GripIcon() {
  return (
    <svg viewBox="0 0 8 13" width="8" height="13" fill="currentColor" aria-hidden>
      <circle cx="1.6" cy="1.6" r="1.3" />
      <circle cx="6.4" cy="1.6" r="1.3" />
      <circle cx="1.6" cy="6.5" r="1.3" />
      <circle cx="6.4" cy="6.5" r="1.3" />
      <circle cx="1.6" cy="11.4" r="1.3" />
      <circle cx="6.4" cy="11.4" r="1.3" />
    </svg>
  );
}

function SpeakerIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden>
      <path
        d="M4 9v6h4l5 4V5L8 9H4zm13.5 3a4.5 4.5 0 0 0-2.4-4v8a4.5 4.5 0 0 0 2.4-4zm2.5 0a7 7 0 0 1-3.8 6.2v-12.4A7 7 0 0 1 20 12z"
        fill="currentColor"
      />
    </svg>
  );
}

function MutedIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden>
      <path
        d="M4 9v6h4l5 4V5L8 9H4zm12.5 1.5 1.8-1.8 1.4 1.4-1.8 1.8 1.8 1.8-1.4 1.4-1.8-1.8-1.8 1.8-1.4-1.4 1.8-1.8-1.8-1.8 1.4-1.4z"
        fill="currentColor"
      />
    </svg>
  );
}

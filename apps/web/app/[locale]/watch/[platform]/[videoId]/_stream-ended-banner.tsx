'use client';

import { useEffect, useRef, useState } from 'react';
import { useI18n } from '@/components/i18n-provider';
import {
  STREAM_STATUS_EVENT,
  type StreamStatus,
  type StreamStatusEventDetail,
} from '@/components/stream-live-state';

interface Props {
  platform: 'youtube' | 'twitch';
  videoId: string;
  /** SSR status. The banner only ever fires for a page that was (or became) live. */
  initialStatus: StreamStatus;
}

/**
 * "This stream has ended" cue under the player.
 *
 * /watch never re-renders itself while open — periodic `router.refresh()` is
 * banned here because it knocks the live embed back to click-to-play — so
 * when a live broadcast ends, the page keeps its live layout by construction:
 * live chat, live pills, no archive controls. The snapshot poll does notice
 * (StreamLiveState broadcasts STREAM_STATUS_EVENT on every change); this is
 * the one place that turns that signal into something the viewer can act on.
 * A full reload is the correct handover to the archive layout, and it is the
 * viewer's call to make — never automatic, mid-playback.
 *
 * Mount it keyed per video: state is per-mount, and a watch→watch client
 * navigation must not carry an "ended" banner onto the next stream.
 */
export function StreamEndedBanner({ platform, videoId, initialStatus }: Props) {
  const { t } = useI18n();
  const [ended, setEnded] = useState(false);
  // A scheduled page that goes live mid-session and then ends deserves the
  // banner too, so "was live" is tracked, not just the SSR status.
  const wasLiveRef = useRef(initialStatus === 'live');

  useEffect(() => {
    const onStatus = (e: Event) => {
      const detail = (e as CustomEvent<StreamStatusEventDetail>).detail;
      if (!detail || detail.platform !== platform || detail.videoId !== videoId) return;
      if (detail.status === 'live') {
        wasLiveRef.current = true;
        return;
      }
      if (detail.status === 'ended' && wasLiveRef.current) setEnded(true);
    };
    window.addEventListener(STREAM_STATUS_EVENT, onStatus);
    return () => window.removeEventListener(STREAM_STATUS_EVENT, onStatus);
  }, [platform, videoId]);

  if (!ended) return null;

  return (
    <div className="ts-watch-ended" role="status">
      <span className="ts-watch-ended__text">{t('watch.endedBanner')}</span>
      <button
        type="button"
        className="ts-watch-action ts-watch-ended__reload"
        onClick={() => window.location.reload()}
      >
        {t('watch.endedReload')}
      </button>
    </div>
  );
}

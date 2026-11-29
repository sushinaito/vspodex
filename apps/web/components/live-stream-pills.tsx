'use client';

import { useEffect, useRef, useState } from 'react';
import { SlotLabel } from './slot-label';
import { useI18n } from '@/components/i18n-provider';
import { formatViewerCountFull } from '@/lib/utils';
import {
  STREAM_STATUS_EVENT,
  STREAM_VIEWERS_EVENT,
  type StreamStatus,
  type StreamStatusEventDetail,
  type StreamViewersEventDetail,
} from '@/components/stream-live-state';
import type { TranslationKey } from '@/lib/i18n';

type Platform = 'youtube' | 'twitch';

const STATUS_LABEL_KEY: Record<StreamStatus, TranslationKey> = {
  live: 'watch.statusLive',
  scheduled: 'watch.statusScheduled',
  ended: 'watch.statusEnded',
};

const STATUS_CLASS: Record<StreamStatus, string> = {
  live: 'ts-pill--live',
  scheduled: 'ts-pill--scheduled',
  ended: 'ts-pill--ended',
};

/**
 * Watch-page title-row status pill. Seeds from the SSR status, then listens for
 * the status transition that {@link StreamLiveState} broadcasts and rolls the
 * label (scheduled → live → ended) while flipping the pill's colour class.
 */
export function LiveStatusPill({
  platform,
  videoId,
  initialStatus,
}: {
  platform: Platform;
  videoId: string;
  initialStatus: StreamStatus;
}) {
  const { t } = useI18n();
  const [status, setStatus] = useState<StreamStatus>(initialStatus);

  useEffect(() => {
    const onStatus = (e: Event) => {
      const detail = (e as CustomEvent<StreamStatusEventDetail>).detail;
      if (detail.platform !== platform || detail.videoId !== videoId) return;
      setStatus(detail.status);
    };
    window.addEventListener(STREAM_STATUS_EVENT, onStatus);
    return () => window.removeEventListener(STREAM_STATUS_EVENT, onStatus);
  }, [platform, videoId]);

  // The pill's colour class lives on a wrapper, not on the SlotLabel element:
  // slot-text adds its own `slot-text` marker class to the element it owns, and
  // if React re-set this element's className on a status change it would clobber
  // that marker (breaking the glyph clipping). The wrapper's class can change
  // freely; the inner SlotLabel's className stays constant.
  return (
    <span className={`ts-pill ${STATUS_CLASS[status]}`}>
      <SlotLabel text={t(STATUS_LABEL_KEY[status])} />
    </span>
  );
}

/**
 * Watch-page title-row concurrent-viewer pill. Seeds from the SSR snapshot, then
 * rolls its digits each time {@link StreamLiveState} broadcasts a fresh count —
 * up when the audience grows, down when it shrinks. Only the number rolls; the
 * surrounding "{count} watching" words stay put across every locale. Hides
 * itself if the stream stops being live. Shows the full grouped count
 * ("14,400", matching the console hero metric) rather than the compact form —
 * the exact number is the point here, and full digits give the slot roll
 * something to animate on every refresh.
 */
export function LiveViewerPill({
  platform,
  videoId,
  initialViewers,
  initialStatus,
}: {
  platform: Platform;
  videoId: string;
  initialViewers: number | null;
  /**
   * SSR status. The pill is mounted for every status so it can APPEAR when a
   * scheduled stream flips live mid-session (the viewers event carries the
   * fresh status); seeding `live` from the real status keeps a scheduled or
   * ended page from flashing a stale count before the first poll.
   */
  initialStatus: StreamStatus;
}) {
  const { t, locale } = useI18n();
  const [viewers, setViewers] = useState<number | null>(initialViewers);
  const [live, setLive] = useState(initialStatus === 'live');
  const [direction, setDirection] = useState<'up' | 'down'>('up');
  const prevRef = useRef<number | null>(initialViewers);

  useEffect(() => {
    const onViewers = (e: Event) => {
      const detail = (e as CustomEvent<StreamViewersEventDetail>).detail;
      if (detail.platform !== platform || detail.videoId !== videoId) return;
      setLive(detail.status === 'live');
      const next = detail.concurrentViewers;
      if (next != null && prevRef.current != null) {
        setDirection(next < prevRef.current ? 'down' : 'up');
      }
      prevRef.current = next;
      setViewers(next);
    };
    window.addEventListener(STREAM_VIEWERS_EVENT, onViewers);
    return () => window.removeEventListener(STREAM_VIEWERS_EVENT, onViewers);
  }, [platform, videoId]);

  if (!live || viewers == null) return null;

  // Split the localized phrase on a sentinel-substituted placeholder so only the
  // number is handed to the roll; the words around it render as plain text.
  const [prefix, suffix] = t('watch.viewersCount', { count: '\u0000' }).split('\u0000');

  return (
    <span className="ts-pill ts-pill--viewers" title={t('watch.viewersTitle')} data-viewer-count>
      {prefix}
      <SlotLabel text={formatViewerCountFull(viewers, locale)} options={{ direction }} />
      {suffix}
    </span>
  );
}

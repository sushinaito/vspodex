'use client';

import { useEffect, useRef, useState } from 'react';
import { LocalTime } from './local-time';
import { useI18n } from '@/components/i18n-provider';
import { formatViewerCount } from '@/lib/utils';
import { useVisibleInterval } from '@/lib/client-query';
import { withRefreshDeadline } from '@/lib/refresh-deadline';
import { createSnapshotPollBudget } from '@/lib/stream-snapshot-poll-budget';

export type StreamStatus = 'scheduled' | 'live' | 'ended';

/**
 * Waiting-room embeds (YouTube player + live_chat, Twitch channel player)
 * often keep serving the pre-live document after the broadcast starts.
 * Reloading the iframe is the only reliable handover; `router.refresh()` is
 * off-limits on /watch because it knocks the player back to click-to-play.
 *
 * True only for scheduled → live. A page that already rendered as live must
 * not rebuild on its first snapshot poll — that poll does not emit an event
 * (see lastEmittedStatus in StreamLiveState), and even if it did, tearing
 * down a playing embed would be the bug this exists to avoid.
 */
export function shouldRebuildEmbedOnGoLive(
  fromStatus: StreamStatus,
  toStatus: StreamStatus,
): boolean {
  return fromStatus === 'scheduled' && toStatus === 'live';
}

/**
 * Window CustomEvent name + payload used to surface the *live* snapshot status
 * to the player, which renders in a sibling component tree (no shared React
 * context). Commit ae0efe4 disabled periodic `router.refresh()` on /watch, so
 * the player's SSR `isEnded` prop never flips mid-session. Without this signal
 * the player's live-edge rejoin guard never trips and a genuinely-ended live
 * stream loops `loadVideoById` forever. The player matches on platform+videoId
 * and flips its `isEndedRef` when status becomes 'ended'. Mirrors the existing
 * SEEK_EVENT bridge in `_description.tsx`.
 */
export const STREAM_STATUS_EVENT = 'tsubaki:stream-status';

export interface StreamStatusEventDetail {
  platform: 'youtube' | 'twitch';
  videoId: string;
  status: StreamStatus;
}

/**
 * Remount key for watch-page embeds. Bumps when this video's snapshot poll
 * reports scheduled → live. Pages opened already-live never see that event.
 */
export function useEmbedRemountOnGoLive(
  platform: 'youtube' | 'twitch',
  videoId: string,
  initialStatus: StreamStatus,
): number {
  const [nonce, setNonce] = useState(0);
  const fromStatusRef = useRef(initialStatus);

  useEffect(() => {
    fromStatusRef.current = initialStatus;
    const onStatus = (e: Event) => {
      const detail = (e as CustomEvent<StreamStatusEventDetail>).detail;
      if (!detail || detail.platform !== platform || detail.videoId !== videoId) return;
      const from = fromStatusRef.current;
      fromStatusRef.current = detail.status;
      if (shouldRebuildEmbedOnGoLive(from, detail.status)) {
        setNonce((n) => n + 1);
      }
    };
    window.addEventListener(STREAM_STATUS_EVENT, onStatus);
    return () => window.removeEventListener(STREAM_STATUS_EVENT, onStatus);
  }, [platform, videoId, initialStatus]);

  return nonce;
}

/**
 * Companion to {@link STREAM_STATUS_EVENT}. Fires on *every* successful poll
 * (not just on change) so sibling islands — the watch-page title-row viewer
 * pill — can roll their digit display in step with the worker's live cadence
 * without standing up a second poller. Carries `status` too so subscribers can
 * hide themselves the moment a stream stops being live.
 */
export const STREAM_VIEWERS_EVENT = 'tsubaki:stream-viewers';

export interface StreamViewersEventDetail {
  collaboratorRevision?: string | null;
  platform: 'youtube' | 'twitch';
  videoId: string;
  status: StreamStatus;
  concurrentViewers: number | null;
}

interface InitialStreamState {
  status: StreamStatus;
  concurrentViewers: number | null;
  actualStartAt: string | null;
  actualEndAt: string | null;
  scheduledStartAt: string | null;
}

interface SnapshotResponse extends InitialStreamState {
  collaboratorRevision?: string | null;
  title: string;
  thumbnailUrl: string | null;
  updatedAt: string;
}

interface Props {
  platform: 'youtube' | 'twitch';
  videoId: string;
  initial: InitialStreamState;
  /** Polling interval (ms). Default 15s — the worker's live cadence is ~30s, so 15s gives roughly one refresh per worker tick. */
  intervalMs?: number;
  className?: string;
  showViewers?: boolean;
}

/**
 * Polls /api/stream/[platform]/[videoId]/snapshot every `intervalMs` and
 * renders the "Live since … · N viewers" line that updates without a page
 * reload. Pauses while the tab is hidden, resumes on visibility. The endpoint
 * reads Postgres and may refresh a watched guest's YouTube lifecycle under
 * the shared status quota. A stalled fetch/body expires before the next tick.
 * Ended streams reconcile for at most eight attempts / two minutes, then
 * stop until the video or SSR status changes (or the page is reloaded).
 *
 * RSC-safe: this component is `'use client'`, takes only serialisable props,
 * and renders its own JSX (no render-prop children — React 19 forbids
 * function children across the server/client boundary).
 */
export function StreamLiveState({
  platform,
  videoId,
  initial,
  intervalMs = 15_000,
  className,
  showViewers = true,
}: Props) {
  const { t } = useI18n();
  const [snap, setSnap] = useState<InitialStreamState>(initial);
  const lastEmittedStatus = useRef(initial.status);
  const pollKey = `${platform}:${videoId}:${initial.status}`;
  const [stoppedKey, setStoppedKey] = useState<string | null>(null);
  const pollBudget = useRef({ key: pollKey, budget: createSnapshotPollBudget(initial.status) });
  useEffect(() => {
    pollBudget.current = { key: pollKey, budget: createSnapshotPollBudget(initial.status) };
    // Exhaustion belongs to the old polling generation, even if a later SSR
    // correction returns to the same video/status string.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setStoppedKey(null);
  }, [pollKey, initial.status]);

  useEffect(() => {
    // Seed from SSR; only a genuine mid-session transition fires the event.
    lastEmittedStatus.current = initial.status;
  }, [platform, videoId, initial.status]);

  useVisibleInterval(
    async (signal) => {
      const budget = pollBudget.current.budget;
      if (!budget.admit()) {
        setStoppedKey(pollKey);
        return;
      }
      try {
        const json = await withRefreshDeadline(signal, async (requestSignal) => {
          const res = await fetch(`/api/stream/${platform}/${encodeURIComponent(videoId)}/snapshot`, {
            signal: requestSignal,
          });
          if (!res.ok) return null;
          return await res.json() as SnapshotResponse;
        });
        if (!json || signal.aborted) return;
        budget.observe(json.status);
        setSnap({
          status: json.status,
          concurrentViewers: json.concurrentViewers,
          actualStartAt: json.actualStartAt,
          actualEndAt: json.actualEndAt,
          scheduledStartAt: json.scheduledStartAt,
        });
        // Every poll: hand the freshly-polled viewer count to the title-row
        // viewer pill (sibling tree) so it can roll its digits. Cheap and fires
        // each tick — the pill diffs against its own last value before animating.
        window.dispatchEvent(
          new CustomEvent<StreamViewersEventDetail>(STREAM_VIEWERS_EVENT, {
            detail: {
              platform,
              videoId,
              status: json.status,
              concurrentViewers: json.concurrentViewers,
              collaboratorRevision: json.collaboratorRevision,
            },
          }),
        );
        // Surface the freshly-polled status to the player (sibling tree). Only
        // emit on change to avoid spamming listeners every interval.
        if (json.status !== lastEmittedStatus.current) {
          lastEmittedStatus.current = json.status;
          window.dispatchEvent(
            new CustomEvent<StreamStatusEventDetail>(STREAM_STATUS_EVENT, {
              detail: { platform, videoId, status: json.status },
            }),
          );
        }
      } catch {
        // Retry on the normal cadence, within the terminal attempt budget.
      } finally {
        if (!signal.aborted && pollBudget.current.key === pollKey && !budget.canContinue()) {
          setStoppedKey(pollKey);
        }
      }
    },
    intervalMs,
    { resetKey: pollKey, enabled: stoppedKey !== pollKey },
  );

  return (
    <div className={className}>
      {snap.status === 'live' && snap.actualStartAt && (
        <>
          {t('stream.startedAt')} <LocalTime date={snap.actualStartAt} mode="time" />
          {showViewers && snap.concurrentViewers != null && (
            <span data-viewer-count> · {t('stream.concurrentViewers', { count: formatViewerCount(snap.concurrentViewers) })}</span>
          )}
        </>
      )}
      {snap.status === 'scheduled' && snap.scheduledStartAt && (
        <>
          {t('stream.scheduledPrefix')} <LocalTime date={snap.scheduledStartAt} mode="datetime" /> {t('stream.scheduledSuffix')}
        </>
      )}
      {snap.status === 'ended' && snap.actualEndAt && (
        <>
          <LocalTime date={snap.actualEndAt} mode="relative" /> {t('stream.endedSuffix')}
        </>
      )}
    </div>
  );
}

import type { YouTubeIframePlayer } from '@/lib/youtube/iframe-api';
import { mapYouTubeState, type PlaybackTime, type PlayerState } from './playback-state';

export function syncPlaybackTime(
  player: YouTubeIframePlayer | null,
  setPlaybackTime: (next: PlaybackTime | ((current: PlaybackTime) => PlaybackTime)) => void,
  setPlayerState?: (next: PlayerState, snapshot?: PlaybackTime) => void,
  previous: PlaybackTime = { current: 0, duration: 0 },
  options: {
    expectedVideoId?: string;
    onVideoMismatch?: (actualVideoId: string | null) => void;
  } = {},
) {
  if (!player) return null;
  try {
    const videoId = getCurrentPlayerVideoId(player);
    if (options.expectedVideoId && videoId && videoId !== options.expectedVideoId) {
      options.onVideoMismatch?.(videoId);
      return null;
    }
    const current = typeof player.getCurrentTime === 'function' ? player.getCurrentTime() : Number.NaN;
    const duration = player.getDuration?.() ?? Number.NaN;
    // Only trust YT's currentTime when it's > 0 OR our last known position
    // was already near zero. Otherwise the iframe is in state -1/5
    // (unstarted/cued — the autoplay-block / bot-wall window) and getCurrentTime
    // returns 0 even though our React state holds the saved resume position.
    // Without this guard the 250 ms poll overwrites the resume target with 0,
    // and the user's "click play to resume" then starts from 0:00.
    // Mirrors the same rule that `readPlaybackSnapshot` already applies.
    const trustCurrent = Number.isFinite(current) && (current > 0 || previous.current <= 1);
    const nextCurrent = trustCurrent ? Math.max(0, current) : previous.current;
    const nextDuration = Number.isFinite(duration) && duration > 0 ? duration : previous.duration;
    const snapshot = { current: nextCurrent, duration: nextDuration };
    setPlaybackTime((prev) => ({
      current: trustCurrent ? Math.max(0, current) : prev.current,
      duration: Number.isFinite(duration) && duration > 0 ? duration : prev.duration,
    }));
    // Polled fallback — YT's message channel can fall silent (e.g. after a
    // listener re-attach) and leave React state stuck on `loading` while
    // playback actually advances. Read the live state straight from the
    // player and reconcile.
    if (setPlayerState && typeof player.getPlayerState === 'function') {
      const live = player.getPlayerState();
      if (typeof live === 'number') setPlayerState(mapYouTubeState(live), snapshot);
    }
    return snapshot;
  } catch {
    // The player can throw while YouTube is replacing the internal frame.
    return null;
  }
}

export function getCurrentPlayerVideoId(player: YouTubeIframePlayer): string | null {
  try {
    const data = player.getVideoData?.();
    const id = data?.video_id ?? data?.videoId;
    if (typeof id === 'string' && id) return id;
  } catch {
    // Fall through to URL parsing.
  }
  try {
    return extractYouTubeVideoId(player.getVideoUrl?.());
  } catch {
    return null;
  }
}

function extractYouTubeVideoId(url: string | undefined): string | null {
  if (!url) return null;
  const match = url.match(/^.*(?:youtu\.be\/|\/v\/|\/embed\/|watch\?v=|[?&]v=)([^#&?]{6,}).*/);
  return match?.[1] ?? null;
}

export function updatePlaybackFromInfo(
  info: unknown,
  setPlayerState: (next: PlayerState, snapshot?: PlaybackTime) => void,
  setPlaybackTime: (next: PlaybackTime | ((current: PlaybackTime) => PlaybackTime)) => void,
  previous: PlaybackTime,
) {
  if (!info || typeof info !== 'object') return;
  const data = info as { playerState?: unknown; currentTime?: unknown; duration?: unknown };
  const snapshot = playbackTimeFromInfo(data, previous);
  setPlaybackTime(snapshot);
  if (typeof data.playerState === 'number') setPlayerState(mapYouTubeState(data.playerState), snapshot);
}

export function playbackTimeFromInfo(
  data: { currentTime?: unknown; duration?: unknown },
  previous: PlaybackTime,
): PlaybackTime {
  // Same trust rule as `syncPlaybackTime` — ignore a 0 currentTime when our
  // last known position was non-zero. YT's infoDelivery emits 0 during the
  // autoplay-block window and we don't want to clobber the saved resume.
  const rawCurrent = typeof data.currentTime === 'number' && Number.isFinite(data.currentTime)
    ? Math.max(0, data.currentTime)
    : null;
  const trustCurrent = rawCurrent !== null && (rawCurrent > 0 || previous.current <= 1);
  return {
    current: trustCurrent ? rawCurrent : previous.current,
    duration: typeof data.duration === 'number' && Number.isFinite(data.duration) && data.duration > 0
      ? data.duration
      : previous.duration,
  };
}

import type { YouTubeIframePlayer } from '@/lib/youtube/iframe-api';
import type { MediaObservation, MusicPlayerPort } from './playback-engine';

export function readMusicObservation(
  player: YouTubeIframePlayer,
  state?: number,
): MediaObservation | null {
  try {
    let videoId: string | null = null;
    try {
      const data = player.getVideoData?.();
      videoId = data?.video_id ?? data?.videoId ?? null;
    } catch { /* Documented URL getter is the fallback. */ }
    if (!videoId) {
      const url = player.getVideoUrl?.();
      if (url) {
        const parsed = new URL(url, 'https://www.youtube.com');
        videoId = parsed.searchParams.get('v') ?? parsed.pathname.match(/\/(?:embed|v)\/([^/]+)/)?.[1] ?? null;
      }
    }
    return { videoId, state: state ?? player.getPlayerState(), current: player.getCurrentTime(),
      duration: player.getDuration(), source: state === undefined ? 'poll' : 'event' };
  } catch { return null; }
}

/** One command path and one observation path; no parallel raw infoDelivery writer. */
export function musicPlayerPort(player: YouTubeIframePlayer): MusicPlayerPort {
  return {
    read: () => readMusicObservation(player),
    load: (videoId, startSeconds) => player.loadVideoById({ videoId, startSeconds }),
    cue: (videoId, startSeconds) => {
      if (!player.cueVideoById) throw new Error('YouTube player is not ready to cue');
      player.cueVideoById({ videoId, startSeconds });
    },
    play: () => player.playVideo(),
    pause: () => player.pauseVideo(),
    seek: (seconds) => player.seekTo(seconds, true),
    volume: (volume) => { player.setVolume(volume); if (volume > 0) player.unMute(); },
  };
}

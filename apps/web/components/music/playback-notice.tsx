'use client';
import { useI18n } from '@/components/i18n-provider';
import type { MusicTrackRow } from '@/lib/music/queries';
import { playbackBridge, useTrackPlaybackState } from './playback-bridge';
import { playbackCopy } from './playback-copy';

export function PlaybackNotice({ track }: { track: MusicTrackRow }) {
  const { locale, t } = useI18n();
  const state = useTrackPlaybackState(track.id, track.durationSeconds);
  const copy = playbackCopy(locale);
  if (!state.failure) return null;
  const isYouTube = track.platform === 'youtube';
  const canShowVideo = isYouTube && state.canShowVideo;
  const message = canShowVideo && state.failure === 'unavailable' ? copy.embedUnavailable : copy.failure[state.failure];
  const original = track.platform === 'youtube'
    ? `https://www.youtube.com/watch?v=${encodeURIComponent(track.platformVideoId)}`
    : `/watch/${track.platform}/${encodeURIComponent(track.platformVideoId)}`;
  return (
    <div className="ts-music-hero__alert" role="status" aria-live="polite" aria-label={message}>
      <div><strong>{copy.phase[state.phase]}</strong><span>{message}</span></div>
      <button type="button" className="ts-music-hero__alert-action" onClick={() => playbackBridge.playTrack(track)}>{copy.retry}</button>
      {canShowVideo && <button type="button" className="ts-music-hero__alert-action" aria-label={t('music.showVideo')}
        onClick={() => playbackBridge.showVideo(track.id)}>{t('music.showVideo')}</button>}
      <a href={original} target="_blank" rel="noopener noreferrer" className="ts-music-hero__alert-action">{copy.open}</a>
    </div>
  );
}

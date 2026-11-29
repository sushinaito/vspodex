import type { PlaybackFailure, PlaybackPhase } from './playback-engine';

export interface PlaybackView {
  isPlaying: boolean;
  canPause: boolean;
  canShowVideo: boolean;
  phase: PlaybackPhase;
  failure: PlaybackFailure;
  currentTime: number;
  duration: number;
  trackId: string | null;
  session: number;
  volume: number;
  durationRevision: number;
  botBlockSuspected: boolean;
}
export const EMPTY_PLAYBACK: PlaybackView = Object.freeze({
  isPlaying: false, canPause: false, canShowVideo: false, phase: 'paused', failure: null,
  currentTime: 0, duration: 0, trackId: null, session: 0, volume: 60,
  durationRevision: 0, botBlockSuspected: false,
});
/** Track identity scopes ALL display values, not just the play icon. */
export function scopePlayback(state: PlaybackView, trackId: string, fallbackDuration: number) {
  if (state.trackId === trackId) return { ...state, isCurrent: true, seekable: state.duration > 0 };
  return { ...state, isCurrent: false, seekable: false, currentTime: 0,
    duration: Number.isFinite(fallbackDuration) ? Math.max(0, fallbackDuration) : 0,
    phase: 'paused' as const, failure: null, canPause: false, canShowVideo: false, isPlaying: false, botBlockSuspected: false };
}
export interface TrackPlayOptions {
  /** The caller already chose the queue; persisted also owns the preference save. */
  selection: 'prepared' | 'persisted';
}
export interface MusicController<T> {
  play(): void;
  playTrack(track: T, options?: TrackPlayOptions): void;
  togglePlay(): void;
  next(): void;
  previous(): void;
  seek(seconds: number): void;
  setVolume(volume: number): void;
  commitVolume(): void;
  /** Presentation only; revealing native controls must not issue media commands. */
  showVideo?(): void;
}
/** Pending commands survive controller replacement; consumption occurs on delivery. */
export function createControllerRegistry<T>(
  schedule: (fn: () => void) => void = queueMicrotask,
  now: () => number = () => performance.now(),
) {
  let controller: MusicController<T> | null = null;
  let pending: { track?: T; options?: TrackPlayOptions; at: number } | null = null;
  const drain = () => {
    if (!controller || !pending) return;
    const command = pending;
    pending = null;
    if (now() - command.at > 25_000) return;
    if (command.track !== undefined) controller.playTrack(command.track, command.options);
    else controller.play();
  };
  return {
    current: () => controller,
    connect(handlers: MusicController<T>) {
      controller = handlers;
      schedule(drain);
      return () => {
        if (controller !== handlers) return false;
        controller = null;
        return true;
      };
    },
    play(track?: T, options?: TrackPlayOptions) {
      if (controller) {
        pending = null;
        if (track !== undefined) controller.playTrack(track, options);
        else controller.play();
      } else pending = { track, options, at: now() };
    },
    toggle() {
      if (controller) controller.togglePlay();
      else pending = pending ? null : { at: now() };
    },
    cancel() { pending = null; },
  };
}

'use client';

import { getUsageContext, trackUsage } from '@/lib/usage/client';
import { PlaybackMeasure } from '@/lib/usage/playback';

import { useEffect, useSyncExternalStore } from 'react';
import { recordPlayAction } from '@/lib/actions/listening';
import { isUuid } from '@/lib/utils';
import type { MusicTrackRow } from '@/lib/music/queries';
import type { TransportSnapshot } from './playback-engine';
import { createControllerRegistry, EMPTY_PLAYBACK, scopePlayback, type MusicController, type PlaybackView, type TrackPlayOptions } from './playback-bridge-core';
import { normalizeMusicDurationSeconds } from './utils';

export type PlaybackController = MusicController<MusicTrackRow>;
const registry = createControllerRegistry<MusicTrackRow>();
let state: PlaybackView = EMPTY_PLAYBACK;
const listeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };
const getSnapshot = () => state;
const getServerSnapshot = () => EMPTY_PLAYBACK;
function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }

// Client-side debounce prevents phase churn or pause/resume from creating a
// server action per edge. Server authorization and debounce remain authoritative.
const recorded = new Map<string, number>();
function reportPlayStart(trackId: string) {
  const now = Date.now();
  const last = recorded.get(trackId);
  if (last !== undefined && now - last < 300_000) return;
  recorded.delete(trackId); recorded.set(trackId, now);
  if (recorded.size > 500) recorded.delete(recorded.keys().next().value!);
  void recordPlayAction(isUuid(trackId) ? { performanceId: trackId } : { trackKey: trackId }).catch(() => {});
}

// Keep the existing on-device duration cache and bound. No new data fetches.
const KNOWN_DURATIONS_KEY = 'tsubaki:musicKnownDurations:v2';
const knownDurations = new Map<string, number>();
let knownDurationsHydrated = false;
function ensureKnownDurationsHydrated() {
  if (knownDurationsHydrated || typeof window === 'undefined') return;
  knownDurationsHydrated = true;
  try {
    const raw = window.localStorage.getItem(KNOWN_DURATIONS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== 'object') return;
    for (const [key, value] of Object.entries(parsed).slice(-500)) {
      const duration = typeof value === 'number' ? normalizeMusicDurationSeconds(value) : null;
      if (duration !== null) knownDurations.set(key, duration);
    }
  } catch { /* Storage is optional. */ }
}
function persistKnownDurations() {
  while (knownDurations.size > 500) knownDurations.delete(knownDurations.keys().next().value!);
  try { window.localStorage.setItem(KNOWN_DURATIONS_KEY, JSON.stringify(Object.fromEntries(knownDurations))); }
  catch { /* Private mode / quota. */ }
}

export const playbackBridge = {
  /** Only this connection may publish; a disposed controller cannot revive UI. */
  connectController(handlers: PlaybackController, canRecord: () => boolean = () => false) {
    const disconnect = registry.connect(handlers);
    let reportedSession: number | null = null;
    let usage = new PlaybackMeasure();
    let usageSession: number | null = null;
    return {
      publish(snapshot: TransportSnapshot) {
        if (registry.current() !== handlers) return;
        if (usageSession !== snapshot.session) { usageSession = snapshot.session; usage = new PlaybackMeasure(); }
        if (snapshot.phase === 'loading' || snapshot.isPlaying) trackUsage('music', 'attempted');
        if (snapshot.failure) trackUsage('music', 'failed');
        usage.sample(snapshot.currentTime, snapshot.isPlaying, Date.now(), getUsageContext());
        if (usage.seconds >= 60) trackUsage('music');
        const next: PlaybackView = { isPlaying: snapshot.isPlaying, canPause: snapshot.canPause,
          canShowVideo: snapshot.attached,
          phase: snapshot.phase, failure: snapshot.failure, currentTime: snapshot.currentTime,
          duration: snapshot.duration, trackId: snapshot.trackId, session: snapshot.session,
          volume: snapshot.volume, durationRevision: state.durationRevision, botBlockSuspected: false };
        if (next.isPlaying && next.trackId && canRecord() && reportedSession !== next.session) {
          reportedSession = next.session;
          reportPlayStart(next.trackId);
        }
        if ((Object.keys(next) as Array<keyof PlaybackView>).every((key) => next[key] === state[key])) return;
        state = Object.freeze(next);
        notify();
      },
      disconnect() {
        if (!disconnect()) return;
        state = Object.freeze({ ...EMPTY_PLAYBACK, volume: state.volume, durationRevision: state.durationRevision });
        notify();
      },
    };
  },
  play() { registry.play(); },
  playTrack(track: MusicTrackRow, options?: TrackPlayOptions) { registry.play(track, options); },
  togglePlay() { registry.toggle(); },
  toggleTrack(track: MusicTrackRow) {
    if (state.trackId === track.id && registry.current()) registry.toggle();
    else registry.play(track);
  },
  cancelPendingPlay() { registry.cancel(); },
  next(): boolean {
    const controller = registry.current();
    if (!controller) return false;
    controller.next();
    return true;
  },
  previous(): boolean {
    const controller = registry.current();
    if (!controller) return false;
    controller.previous();
    return true;
  },
  seek(seconds: number, trackId?: string) {
    if (!Number.isFinite(seconds) || (trackId !== undefined && state.trackId !== trackId)) return;
    registry.current()?.seek(Math.max(0, Math.min(state.duration || seconds, seconds)));
    // No second optimistic store writer: the engine publishes synchronously.
  },
  setVolume(volume: number) {
    if (Number.isFinite(volume)) registry.current()?.setVolume(volume);
  },
  commitVolume() { registry.current()?.commitVolume(); },
  showVideo(trackId: string) {
    if (state.trackId !== trackId || !state.canShowVideo) return;
    registry.current()?.showVideo?.();
  },
  recordTrackDuration(trackId: string, seconds: number) {
    const next = normalizeMusicDurationSeconds(seconds);
    if (!trackId || next === null) return;
    ensureKnownDurationsHydrated();
    if (knownDurations.get(trackId) === next) return;
    knownDurations.delete(trackId); knownDurations.set(trackId, next); persistKnownDurations();
    state = Object.freeze({ ...state, durationRevision: state.durationRevision + 1 });
    notify();
  },
  getKnownDuration(trackId: string) { return knownDurations.get(trackId); },
};

export function usePlaybackState(): PlaybackView {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  useEffect(() => {
    if (knownDurationsHydrated) return;
    ensureKnownDurationsHydrated();
    if (knownDurations.size === 0) return;
    state = Object.freeze({ ...state, durationRevision: state.durationRevision + 1 });
    notify();
  }, []);
  return snapshot;
}
export function useTrackPlaybackState(trackId: string, duration: number | null) {
  const playback = usePlaybackState();
  // Another boundary can hydrate the device cache before this one. Keep the
  // server snapshot deterministic, then adopt cached duration after hydration.
  const fallback = playback === EMPTY_PLAYBACK ? duration : playbackBridge.getKnownDuration(trackId) ?? duration;
  return scopePlayback(playback, trackId, fallback ?? 0);
}
export function useIsPlaying(): boolean {
  return useSyncExternalStore(subscribe, () => state.isPlaying, () => false);
}
export function useBotBlockSuspected(): boolean {
  return useSyncExternalStore(subscribe, () => state.botBlockSuspected, () => false);
}

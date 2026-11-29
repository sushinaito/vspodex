/**
 * Pure, testable decisions for the music player's state machine.
 *
 * The actual React component (`MusicPlayerPanel`) owns the iframe, refs, and
 * effects. This module owns the *decisions* the component delegates to —
 * "should we treat this state as ended?", "is this YT reading bogus?", "is
 * playback live right now?" — so they can be unit-tested without rendering
 * the component or mocking the YouTube IFrame API.
 *
 * The functions here take their inputs as plain values rather than reading
 * from refs, so the same logic powers both the panel (which threads ref
 * values in) and the bridge (which uses the panel-published snapshot).
 */
export type PlayerState = 'idle' | 'loading' | 'playing' | 'paused' | 'buffering' | 'ended';

export interface PlaybackTime {
  current: number;
  duration: number;
}

/**
 * Stickiness window after a user-initiated `seekTo`. While in the window,
 * any incoming reading whose `current` disagrees with `target` by > 2s is
 * stale (YT hasn't processed the seek yet) and gets rejected.
 */
export interface SeekTarget {
  target: number;
  until: number;
}

export function mapYouTubeState(state: unknown): PlayerState {
  switch (state) {
    case 1: return 'playing';
    case 2: return 'paused';
    case 3: return 'buffering';
    case 0: return 'ended';
    case -1:
    case 5: return 'loading';
    default: return 'idle';
  }
}

export function clampPlaybackStart(seconds: number, duration: number): number {
  const current = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  if (!Number.isFinite(duration) || duration <= 0) return current;
  const maxStart = duration > 0.5 ? duration - 0.25 : duration;
  return Math.max(0, Math.min(maxStart, current));
}

export function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return 60;
  return Math.max(0, Math.min(100, Math.round(value)));
}

/**
 * "Near the end" threshold (1.5s). Used both by `shouldTreatPlaybackAsEnded`
 * (so a brief paused/loading near the end auto-advances the queue) and by
 * `watchForEndStall` (so a stuck `playing` state at end-of-track also
 * advances).
 */
export function isNearPlaybackEnd(current: number, duration: number): boolean {
  if (!Number.isFinite(current) || !Number.isFinite(duration) || duration <= 0) return false;
  return current >= Math.max(0, duration - 1.5);
}

/**
 * When YT fires `ended`, derive the correct duration to lock in. YT
 * occasionally reports a duration that's 0–2s longer than the real audio
 * (re-cuts, metadata races); when the song actually ended at `current`,
 * we trust the lower of the two.
 */
export function inferEndedDuration(snapshot: PlaybackTime): number {
  const { current, duration } = snapshot;
  if (!Number.isFinite(duration) || duration <= 0) {
    return Number.isFinite(current) && current > 0 ? current : 0;
  }
  if (
    Number.isFinite(current)
    && current > 1
    && current < duration
    && duration - current <= 2
  ) {
    return current;
  }
  return duration;
}

export function formatPlaybackTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';
  const total = Math.floor(seconds);
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

/**
 * Decide whether `next` state should be treated as ended (firing
 * `handlePlaybackEnded`) given the current snapshot and timing context.
 *
 * The suppress window is the central protection. Track changes, manual
 * resumes, and seeks all extend it so a transient `paused` reading mid-
 * settle doesn't accidentally advance the queue. Without this guard a
 * seek into the last ~1.5s of a track (or even a seek BACKWARD from a
 * near-end position, when YT briefly returns the OLD currentTime under
 * `paused` state) fires the queue advance.
 */
export function shouldTreatPlaybackAsEnded(
  next: PlayerState,
  snapshot: PlaybackTime,
  ctx: { transportIntent: boolean; suppressEndedUntil: number; now: number },
): boolean {
  if (!ctx.transportIntent) return false;
  if (ctx.now < ctx.suppressEndedUntil) return false;
  if (next === 'ended') return true;
  if (next !== 'paused' && next !== 'idle' && next !== 'loading') return false;
  return isNearPlaybackEnd(snapshot.current, snapshot.duration);
}

/**
 * Single source of truth for "is the music actually playing right now?".
 * Drives the play/pause icon on every surface (sidebar panel, hero, mini-
 * strip, nav indicator) and the panel's transport-toggle action so they
 * always agree.
 *
 * Strict definition:
 * - `playing | buffering` always qualifies.
 * - `loading` qualifies only when the user wants transport AND we've
 *   confirmed YT actually played at some point in this session
 *   (`lastConfirmedActiveAt > 0`). That keeps brief mid-session loading
 *   transitions during a track change rendering as "playing", but a fresh
 *   mount where YT is stuck in unstarted (autoplay block / bot wall) shows
 *   as "paused" — without us mutating any state. The transport-intent
 *   loop keeps trying to play, so any user gesture elsewhere on the page
 *   unblocks it.
 * - `paused` never qualifies. When YT pauses on its own, the icon must
 *   reflect reality so clicking it resumes instead of triggering another
 *   pause.
 */
export function decideIsPlaying(ctx: {
  closed: boolean;
  playing: boolean;
  transportIntent: boolean;
  playerState: PlayerState;
  lastConfirmedActiveAt: number;
}): boolean {
  if (ctx.closed) return false;
  if (!ctx.playing) return false;
  if (ctx.playerState === 'playing' || ctx.playerState === 'buffering') return true;
  if (
    ctx.playerState === 'loading'
    && ctx.transportIntent
    && ctx.lastConfirmedActiveAt > 0
  ) return true;
  return false;
}

/**
 * A large backward reading awaiting confirmation. Recorded on first sight,
 * confirmed (and applied) when the next reading is consistent with the
 * candidate having progressed in real time since it was recorded.
 */
export interface BackwardCandidate {
  current: number;
  at: number;
}

/** Backward jumps below this are treated as YT noise and always rejected. */
const BACKWARD_NOISE_MAX_SECONDS = 3;
/** A backward candidate older than this is stale and gets re-recorded. */
const BACKWARD_CANDIDATE_TTL_MS = 2500;
/** Confirmation tolerance between a candidate and the follow-up reading. */
const BACKWARD_CONFIRM_TOLERANCE_SECONDS = 2;

type FilterAction =
  | { kind: 'reject'; backwardCandidate?: BackwardCandidate }
  | { kind: 'duration-only'; duration: number }
  | { kind: 'apply'; value: PlaybackTime };

/**
 * Filter a candidate playback-time update against the current state. Three
 * outcomes:
 *  - `apply`: trust the reading, replace state.
 *  - `duration-only`: position is bogus (stale or backward) but a fresh
 *    duration came along — adopt only that.
 *  - `reject`: ignore entirely. May carry a `backwardCandidate` for the
 *    caller to remember (see below).
 *
 * Rejection rules in priority order:
 *  1. Transport off → only duration corrections, never position.
 *  2. Inside the seek-stickiness window AND > 2s from target → YT hasn't
 *     processed the seek; the reading is the OLD position.
 *  3. Not actually live (paused/loading/idle) AND forward progress → YT is
 *     reporting a running clock without PLAYING/BUFFERING (skip autoplay
 *     block). Exception: a quiet paused player (>4s) may accept a native
 *     seek. Duration-only updates still pass.
 *  4. Currently or recently live AND backward jump:
 *     - small (< 3s): YT noise during quality swaps / state churn — reject.
 *     - large (≥ 3s): could be noise, but could also be the truth after our
 *       position over-advanced (wall-clock projection while the tab was
 *       hidden and YT silently paused). A single stale reading must not snap
 *       the bar back, but a SUSTAINED disagreement is YT's own clock and
 *       must win — otherwise every truthful reading gets rejected until real
 *       playback catches up to the phantom position, freezing the bar for
 *       minutes. Resolution: record the reading as a candidate; when the
 *       next reading is consistent with that candidate having progressed in
 *       real time (fresh candidate, within tolerance), apply it.
 */
export function filterPlaybackUpdate(
  previous: PlaybackTime,
  next: PlaybackTime,
  ctx: {
    now: number;
    transportIntent: boolean;
    seekTarget: SeekTarget | null;
    playerState: PlayerState;
    lastNonZeroAt: number;
    backwardCandidate?: BackwardCandidate | null;
  },
): FilterAction {
  const durationChanged = next.duration !== previous.duration && next.duration > 0;

  const reject = (backwardCandidate?: BackwardCandidate): FilterAction => {
    if (durationChanged) return { kind: 'duration-only', duration: next.duration };
    return backwardCandidate ? { kind: 'reject', backwardCandidate } : { kind: 'reject' };
  };

  if (!ctx.transportIntent) return reject();

  const seek = ctx.seekTarget;
  if (
    seek
    && ctx.now < seek.until
    && Math.abs(next.current - seek.target) > 2
  ) {
    return reject();
  }

  // Skip / autoplay-block: YT can report a running currentTime while the
  // iframe stays in unstarted/cued/paused. That moved the hero bar while
  // decideIsPlaying still showed Play. Keep the clock frozen until YT is
  // actually live. Native paused seeks after a quiet period still apply.
  const liveState = ctx.playerState === 'playing' || ctx.playerState === 'buffering';
  const quietForNativeSeek = ctx.lastNonZeroAt > 0 && ctx.now - ctx.lastNonZeroAt >= 4000;
  if (!liveState && !quietForNativeSeek && next.current > previous.current + 0.05) {
    return reject();
  }

  const sawRecentProgress = ctx.lastNonZeroAt > 0 && ctx.now - ctx.lastNonZeroAt < 4000;
  const jumpedBackward = next.current < previous.current - 0.02;
  if ((liveState || sawRecentProgress) && jumpedBackward) {
    const delta = previous.current - next.current;
    if (delta < BACKWARD_NOISE_MAX_SECONDS) return reject();
    const candidate = ctx.backwardCandidate;
    if (candidate && ctx.now - candidate.at <= BACKWARD_CANDIDATE_TTL_MS) {
      const expected = candidate.current + (ctx.now - candidate.at) / 1000;
      if (Math.abs(next.current - expected) <= BACKWARD_CONFIRM_TOLERANCE_SECONDS) {
        return { kind: 'apply', value: next };
      }
    }
    return reject({ current: next.current, at: ctx.now });
  }

  return { kind: 'apply', value: next };
}

/**
 * Wall-clock projection between YT poll ticks. When the iframe's poll
 * cadence drops (background tab, throttled timer), the bar would otherwise
 * appear frozen even though audio kept playing. This advances `current`
 * from the last anchored clock value by elapsed real time, capped at
 * `duration` so it can't run past the track.
 *
 * Returns null when projection should NOT happen (transport off, not actually
 * playing/buffering, no duration yet, no recent live confirmation, tab hidden).
 *
 * `hidden` short-circuits projection entirely: there is nothing to render
 * in a hidden tab, and YT may have silently paused under background
 * throttling without delivering the state change — projecting there runs
 * the position ahead of reality for the whole hidden period, and the
 * backward-jump filter then pins the bar at the phantom position after
 * return. The visible-transition reconcile re-anchors from the player's
 * own clock instead.
 *
 * The effective anchor is `max(clock.at, lastConfirmedActiveAt)`. The clock
 * may have been seeded before audio actually started — e.g. iframe-ready
 * fires while autoplay is still blocked on refresh, or YT goes
 * playing → paused → playing across a real pause. Without the clamp, the
 * gap between clock anchoring and audio actually being live would get
 * counted as elapsed playback and the bar would leap ahead of reality on
 * the next tick after YT confirms playing.
 */
export function projectPlayback(ctx: {
  playing: boolean;
  transportIntent: boolean;
  playerState: PlayerState;
  lastConfirmedActiveAt: number;
  clock: { current: number; at: number };
  previous: PlaybackTime;
  now: number;
  hidden?: boolean;
}): PlaybackTime | null {
  if (ctx.hidden) return null;
  if (!ctx.playing || !ctx.transportIntent) return null;
  if (ctx.playerState !== 'playing' && ctx.playerState !== 'buffering') return null;
  if (ctx.previous.duration <= 0) return null;
  const hasRecentActive = ctx.now - ctx.lastConfirmedActiveAt < 8000;
  if (ctx.playerState !== 'playing' && !hasRecentActive) return null;

  const effectiveAt = Math.max(ctx.clock.at, ctx.lastConfirmedActiveAt);
  const projected = Math.min(
    ctx.previous.duration,
    ctx.clock.current + Math.max(0, ctx.now - effectiveAt) / 1000,
  );
  if (projected <= ctx.previous.current + 0.05) return ctx.previous;
  return { ...ctx.previous, current: projected };
}

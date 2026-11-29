/**
 * Music transport owner. No React, browser globals, timers, persistence or I/O.
 * The adapter supplies a monotonic clock and a player port. React subscribes to
 * the cached immutable snapshot; event handlers never mutate React updaters.
 *
 * There is deliberately NO wall-clock playhead projection. At 4 samples/sec,
 * accepted media positions are sufficiently granular and cannot manufacture
 * progress, contaminate resume state, or become evidence of their own truth.
 */
export type PlaybackPhase = 'paused' | 'loading' | 'playing' | 'buffering' | 'ended' | 'blocked' | 'error';
export type PlaybackFailure = 'autoplay' | 'startup' | 'interrupted' | 'unavailable' | 'seek' | 'pause' | null;
export interface PlaybackTrack { id: string; videoId: string; duration: number }
export interface MediaObservation {
  videoId: string | null;
  state: number;
  current: number;
  duration: number;
  source: 'event' | 'poll';
}
export interface MusicPlayerPort {
  read(): MediaObservation | null;
  load(videoId: string, seconds: number): void;
  cue(videoId: string, seconds: number): void;
  play(): void;
  pause(): void;
  seek(seconds: number): void;
  volume(value: number): void;
}
export interface TransportSnapshot {
  trackId: string;
  videoId: string;
  session: number;
  mount: number;
  attached: boolean;
  ready: boolean;
  engaged: boolean;
  intent: boolean;
  phase: PlaybackPhase;
  failure: PlaybackFailure;
  isPlaying: boolean;
  canPause: boolean;
  currentTime: number;
  duration: number;
  durationConfirmed: boolean;
  volume: number;
}
interface PlayAttempt { started: number; deadline: number; readyAt: number | null; sent: number }
interface SeekAttempt { target: number; started: number; deadline: number; kind: 'load' | 'seek' }
interface RawPoint { current: number; at: number }
export interface PlaybackTrace {
  at: number;
  event: string;
  session: number;
  mount: number;
  trackId: string;
  phase: PlaybackPhase;
  intent: boolean;
  current: number;
  observation?: MediaObservation;
}
export const PLAYBACK_LIMITS = Object.freeze({
  tickMs: 250,
  startupMs: 25_000,
  acknowledgeMs: 10_000,
  maxPlayCommands: 3,
  seekMs: 5_000,
  pauseMs: 1_500,
  staleMs: 4_000,
  interruptedMs: 12_000,
  traceEntries: 200,
});
const finite = (n: number, fallback = 0) => Number.isFinite(n) ? Math.max(0, n) : fallback;
const volumeValue = (n: number) => Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : 60;
function startAt(n: number, duration: number): number {
  const value = finite(n);
  return duration > 0 ? Math.min(value, Math.max(0, duration - 0.25)) : value;
}

export class PlaybackEngine {
  private value: TransportSnapshot;
  private readonly listeners = new Set<() => void>();
  private port: MusicPlayerPort | null = null;
  private loadedSession = 0;
  private attempt: PlayAttempt | null = null;
  private seeking: SeekAttempt | null = null;
  private pausing: { deadline: number; sent: number; lastSent: number } | null = null;
  private raw: RawPoint | null = null;
  private backward: RawPoint | null = null;
  private progressReadings = 0;
  private lastProgressAt = 0;
  private stalledAt: number | null = null;
  private hasPlayed = false;
  private handledEnd = false;
  private hidden = false;
  private traceEnabled = false;
  private readonly trace: PlaybackTrace[] = [];

  constructor(
    track: PlaybackTrack,
    seconds = 0,
    volume = 60,
    private readonly now: () => number = () => performance.now(),
    private readonly onEnded: (snapshot: TransportSnapshot) => void = () => {},
  ) {
    const duration = finite(track.duration);
    this.value = Object.freeze({
      trackId: track.id, videoId: track.videoId, session: 1, mount: 1,
      attached: false, ready: false, engaged: false, intent: false,
      phase: 'paused', failure: null, isPlaying: false, canPause: false,
      currentTime: startAt(seconds, duration), duration, durationConfirmed: false,
      volume: volumeValue(volume),
    });
  }

  getSnapshot = (): TransportSnapshot => this.value;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  enableTrace(enabled: boolean): void { this.traceEnabled = enabled; if (!enabled) this.trace.length = 0; }
  getTrace = (): PlaybackTrace[] => this.trace.map((item) => ({ ...item }));

  private log(event: string, observation?: MediaObservation): void {
    if (!this.traceEnabled) return;
    const s = this.value;
    this.trace.push({ at: this.now(), event, session: s.session, mount: s.mount,
      trackId: s.trackId, phase: s.phase, intent: s.intent, current: s.currentTime,
      ...(observation ? { observation: { ...observation } } : {}), });
    if (this.trace.length > PLAYBACK_LIMITS.traceEntries) this.trace.shift();
  }
  private publish(patch: Partial<TransportSnapshot>): void {
    const next = { ...this.value, ...patch };
    next.isPlaying = next.attached && next.intent && next.phase === 'playing';
    next.canPause = next.attached && next.intent && ['loading', 'playing', 'buffering'].includes(next.phase);
    if ((Object.keys(next) as Array<keyof TransportSnapshot>).every((key) => next[key] === this.value[key])) return;
    this.value = Object.freeze(next);
    for (const listener of this.listeners) listener();
  }
  private call(operation: (port: MusicPlayerPort) => void): boolean {
    if (!this.port) return false;
    try { operation(this.port); return true; }
    catch { this.fail('unavailable'); return false; }
  }
  private cancelCommands(): void { this.attempt = null; this.seeking = null; this.pausing = null; }
  private resetEvidence(): void {
    this.raw = null; this.backward = null; this.progressReadings = 0;
    this.lastProgressAt = this.now(); this.stalledAt = null;
  }

  /** Metadata restoration selects without playing. Explicit picks pass play=true. */
  select(track: PlaybackTrack, seconds = 0, play = false, restart = false): void {
    if (!restart && track.id === this.value.trackId && track.videoId === this.value.videoId) return;
    this.cancelCommands(); this.resetEvidence(); this.hasPlayed = false; this.handledEnd = false;
    this.publish({ trackId: track.id, videoId: track.videoId, session: this.value.session + 1,
      currentTime: startAt(seconds, finite(track.duration)), duration: finite(track.duration),
      durationConfirmed: false, intent: false, phase: 'paused', failure: null });
    this.log('select');
    if (play) this.play();
    else if (this.value.ready) this.loadSelected();
  }

  /** Prepare a paused embed on a music control surface before the Play gesture. */
  prepare(): void {
    if (this.value.attached || this.value.engaged) return;
    this.publish({ attached: true });
    this.log('prepare');
  }

  play(): void {
    if (this.value.isPlaying) return;
    if (this.value.phase === 'ended') {
      this.select({ id: this.value.trackId, videoId: this.value.videoId, duration: this.value.duration }, 0, true, true);
      return;
    }
    if (this.value.phase === 'error' && (!this.value.ready || this.value.failure === 'unavailable')) this.detach();
    // Clicking Play again must not extend an outstanding attempt's deadline.
    if (this.attempt && this.value.intent) return;
    this.pausing = null;
    const now = this.now();
    this.attempt = { started: now, deadline: now + PLAYBACK_LIMITS.startupMs,
      readyAt: this.value.ready ? now : null, sent: 0 };
    this.resetEvidence();
    this.publish({ attached: true, engaged: true, intent: true, phase: 'loading', failure: null });
    this.log('play');
    if (this.value.ready) {
      if (this.loadedSession !== this.value.session) this.loadSelected();
      else {
        if (this.seeking) {
          this.seeking = { ...this.seeking, started: now,
            deadline: now + (this.seeking.kind === 'load' ? PLAYBACK_LIMITS.acknowledgeMs : PLAYBACK_LIMITS.seekMs) };
          // Paused iframes can defer seekTo until playback resumes. Reissue the
          // retained target once in this explicit gesture, including after Retry.
          const seek = this.seeking;
          if (seek.kind === 'seek') this.call((port) => port.seek(seek.target));
        }
        this.sendPlay();
      }
    }
  }

  pause(): void {
    this.attempt = null; this.stalledAt = null;
    // Keep an unacknowledged target without running a timeout while paused.
    if (this.seeking) this.seeking = { ...this.seeking, deadline: Number.POSITIVE_INFINITY };
    this.pausing = this.value.ready
      ? { deadline: this.now() + PLAYBACK_LIMITS.pauseMs, sent: 1, lastSent: this.now() }
      : null;
    this.publish({ intent: false, phase: 'paused', failure: null });
    this.log('pause');
    this.call((port) => port.pause());
  }
  toggle(): void { if (this.value.canPause) this.pause(); else this.play(); }

  /** Cancels the old player's ownership before its destroy callbacks can fire. */
  detach(): void {
    const port = this.port;
    this.port = null; this.loadedSession = 0; this.cancelCommands(); this.resetEvidence();
    this.publish({ mount: this.value.mount + 1, attached: false, ready: false, intent: false, phase: 'paused' });
    try { port?.pause(); } catch { /* The adapter may already have removed its iframe. */ }
    this.log('detach');
  }
  /** Called only after the official API onReady. Late readiness obeys current intent. */
  attach(port: MusicPlayerPort, mount: number): void {
    if (mount !== this.value.mount || !this.value.attached) return;
    this.port = port;
    if (this.attempt) this.attempt.readyAt = this.now();
    this.publish({ ready: true });
    this.call((p) => p.volume(this.value.volume));
    this.loadSelected();
    this.log('ready');
  }
  /** Adapter cleanup (including Strict Mode replay) does not cancel user intent. */
  releasePort(mount: number): void {
    if (mount !== this.value.mount) return;
    this.port = null; this.loadedSession = 0;
    if (this.attempt) this.attempt.readyAt = null;
    this.publish({ ready: false });
  }

  private loadSelected(): void {
    if (!this.port || !this.value.ready) return;
    const s = this.value;
    if (s.intent && this.attempt && this.attempt.sent >= PLAYBACK_LIMITS.maxPlayCommands) return;
    this.loadedSession = s.session;
    this.resetEvidence(); this.hasPlayed = false; this.handledEnd = false;
    this.seeking = { target: s.currentTime, started: this.now(), kind: 'load',
      deadline: s.intent ? this.now() + PLAYBACK_LIMITS.acknowledgeMs : Number.POSITIVE_INFINITY };
    if (s.intent) {
      if (this.attempt) this.attempt.sent += 1;
      if (this.call((port) => port.load(s.videoId, s.currentTime)) && this.value.session === s.session) {
        // Keep both official commands in the user's click. Mobile browsers can
        // consume activation before a later React effect or timer sends Play.
        // sendPlay checks current intent and counts toward the same fixed cap.
        this.sendPlay();
      }
    } else {
      this.call((port) => { port.cue(s.videoId, s.currentTime); port.pause(); });
    }
  }
  private sendPlay(): void {
    if (!this.value.intent || !this.value.ready || !this.attempt) return;
    if (this.attempt.sent >= PLAYBACK_LIMITS.maxPlayCommands) return;
    this.attempt.sent += 1;
    this.call((port) => port.play());
    this.log('play-command');
  }

  setVolume(value: number): void {
    const volume = volumeValue(value);
    this.publish({ volume });
    this.call((port) => port.volume(volume));
  }
  seek(seconds: number): void {
    if (!Number.isFinite(seconds)) return;
    const target = startAt(seconds, this.value.duration);
    const now = this.now();
    this.seeking = { target, started: now,
      deadline: this.value.intent ? now + PLAYBACK_LIMITS.seekMs : Number.POSITIVE_INFINITY, kind: 'seek' };
    this.resetEvidence();
    this.publish({ currentTime: target });
    this.log('seek');
    this.call((port) => port.seek(target));
  }

  blocked(mount: number, videoId: string | null): void {
    if (mount !== this.value.mount || !this.value.intent || (videoId && videoId !== this.value.videoId)) return;
    this.fail('autoplay');
  }
  unavailable(mount: number, code?: number): void {
    if (mount !== this.value.mount || !this.value.attached) return;
    // Preserve the provider's code only in the existing opt-in bounded trace.
    // Error 150 can accompany different native messages, including a sign-in
    // gate; it is not enough evidence to classify the browser as bot-blocked.
    if (typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 999) this.log(`youtube-error:${code}`);
    this.fail('unavailable');
  }
  private fail(failure: Exclude<PlaybackFailure, null>): void {
    const pendingSeek = failure === 'seek' ? this.seeking : null;
    this.cancelCommands(); this.stalledAt = null;
    if (pendingSeek) this.seeking = { ...pendingSeek, deadline: Number.POSITIVE_INFINITY };
    this.publish({ intent: false, phase: failure === 'autoplay' ? 'blocked' : 'error', failure });
    this.pausing = this.port && this.value.ready
      ? { deadline: this.now() + PLAYBACK_LIMITS.pauseMs, sent: 1, lastSent: this.now() } : null;
    try { this.port?.pause(); } catch { /* Error reporting must not recurse. */ }
    this.log(`failure:${failure}`);
  }

  observe(observation: MediaObservation, mount = this.value.mount): void {
    if (mount !== this.value.mount || !this.value.attached || !this.value.ready) return;
    if (observation.videoId !== this.value.videoId) { this.log('reject:identity', observation); return; }
    const { state, current, duration } = observation;
    if (!Number.isFinite(current) || current < 0 || ![-1, 0, 1, 2, 3, 5].includes(state)) return;
    const now = this.now();
    this.log('observe', observation);

    // Pause can settle at the old position while an iframe defers seekTo. Its
    // acknowledgement is independent of seek acknowledgement; retain the target.
    if (this.pausing) {
      if (state === 2 || state === 5 || state === -1 || state === 0) {
        this.pausing = null;
        this.resetEvidence();
        this.publish({ currentTime: this.seeking || (current === 0 && !this.hasPlayed) ? this.value.currentTime : current,
          phase: this.value.failure ? this.value.phase : 'paused' });
        return;
      } else {
        if (now - this.pausing.lastSent >= 500 && this.pausing.sent < 3) {
          this.pausing.sent += 1; this.pausing.lastSent = now;
          this.call((port) => port.pause());
        }
        return;
      }
    }

    // Same-video reloads (repeat-one) have no remote generation identifier.
    // Require a position near the requested start before accepting terminal or
    // old-position samples. Never relabel old same-iframe events with a new id.
    if (this.seeking) {
      const seek = this.seeking;
      const allowance = this.value.intent ? Math.min(5, Math.max(0, now - seek.started) / 1000) : 0;
      if (current < seek.target - 2 || current > seek.target + 2 + allowance) {
        this.log('reject:seek-settle', observation);
        return;
      }
      // Unstarted/cued zero is not an acknowledgement of a nonzero resume.
      if (current === 0 && seek.target > 1 && state !== 1) return;
      // Unstarted/buffering zero is only a loading placeholder, not proof
      // that a load/repeat/seek reached its target. Keeping the fence prevents
      // the following cached old PLAYING/ENDED position from being adopted.
      if (state === -1 || state === 3 || state === 0 || (state === 5 && this.value.intent)) return;
      this.seeking = null;
      this.raw = null; this.backward = null; this.progressReadings = 0;
    }

    // Independent media-clock evidence, never a projected display position.
    // Duplicated event/poll reads at the same instant do not count twice.
    const previousRaw = this.raw;
    if (!previousRaw || now - previousRaw.at >= 150) {
      const elapsed = previousRaw ? (now - previousRaw.at) / 1000 : 0;
      const delta = previousRaw ? current - previousRaw.current : 0;
      const continuous = elapsed >= 0.15 && elapsed <= 1.5 && delta > 0.02 && delta <= elapsed * 4 + 0.25;
      this.progressReadings = continuous ? this.progressReadings + 1 : 0;
      if (continuous) this.lastProgressAt = now;
      this.raw = { current, at: now };
    }
    const clockIsAdvancing = this.progressReadings >= 2;

    if (state === 0) {
      // A delayed terminal callback has no video/session id of its own. Its
      // getters may already describe the NEW video. Require an actual EOF
      // position, never infer an end from paused/buffering or a projected clock.
      const terminalDuration = finite(duration, this.value.duration) || this.value.duration;
      if (terminalDuration <= 0 || current <= 0 || current < Math.max(0, terminalDuration - 2)) {
        this.log('reject:early-ended', observation);
        return;
      }
      if (this.hasPlayed && !this.handledEnd && this.value.intent) {
        this.handledEnd = true; this.cancelCommands();
        const endDuration = finite(duration, this.value.duration) || this.value.duration;
        this.publish({ phase: 'ended', intent: false, currentTime: endDuration > 0 ? endDuration : current,
          duration: endDuration, durationConfirmed: endDuration > 0 });
        this.log('ended');
        this.onEnded(this.value);
      }
      return;
    }

    // Poll getters cache state; a static cached PLAYING value cannot undo a
    // settled user pause or failure, even if a delayed callback says PLAYING.
    // Native external Play is adopted after actual clock progression; our own
    // explicit Play can be acknowledged immediately by a PLAYING observation.
    const live = clockIsAdvancing || (state === 1 && this.value.intent);
    if (live) {
      // Large AND small backward corrections are bounded: a second distinct,
      // consistent reading wins. No indefinite monotonic-display deadlock.
      if (current < this.value.currentTime - 0.02) {
        const candidate = this.backward;
        if (!candidate || now - candidate.at < 150 || now - candidate.at > 2500 || Math.abs(current - candidate.current) > 2) {
          if (!candidate || now - candidate.at >= 150) this.backward = { current, at: now };
          return;
        }
      }
      this.backward = null;
      if (!this.hasPlayed || this.attempt) this.lastProgressAt = now;
      this.hasPlayed = true; this.attempt = null;
      const fresh = now - this.lastProgressAt < PLAYBACK_LIMITS.staleMs;
      this.stalledAt = fresh ? null : this.stalledAt ?? this.lastProgressAt;
      this.publish({ phase: fresh ? 'playing' : 'buffering', failure: null, intent: true, engaged: true,
        currentTime: current, duration: finite(duration, this.value.duration) || this.value.duration,
        durationConfirmed: (duration > 0 && clockIsAdvancing) || this.value.durationConfirmed });
      return;
    }

    if (this.value.failure) return;
    if (state === 2) {
      if (this.value.intent && this.attempt) {
        // A pending play is cancellable Loading, not a lying paused icon.
        // Its fixed deadline does not move when a retry is sent.
        this.publish({ phase: 'loading' });
      } else if (this.hidden && this.value.intent) {
        this.publish({ phase: 'buffering' });
      } else {
        const wasPaused = this.value.phase === 'paused';
        this.publish({ intent: false, phase: 'paused', failure: null,
          ...(wasPaused ? {} : { currentTime: current }) });
      }
      return;
    }
    if (this.value.intent) {
      if (this.stalledAt === null) this.stalledAt = now;
      this.publish({ phase: state === 3 ? 'buffering' : 'loading' });
    }
  }

  sample(): void {
    if (!this.port || !this.value.ready) return;
    let observation: MediaObservation | null = null;
    try { observation = this.port.read(); } catch { /* A replacement frame may not have getters yet. */ }
    if (observation) this.observe(observation);
  }
  tick(): void {
    if (this.hidden) return;
    this.sample();
    const now = this.now();
    const attempt = this.attempt;
    if (attempt) {
      const deadline = attempt.readyAt === null ? attempt.deadline
        : Math.min(attempt.deadline, attempt.readyAt + PLAYBACK_LIMITS.acknowledgeMs);
      if (now >= deadline) { this.fail('startup'); return; }
      if (attempt.readyAt !== null) {
        const due = attempt.sent === 1 ? 300 : 1000;
        if (attempt.sent < PLAYBACK_LIMITS.maxPlayCommands && now - attempt.readyAt >= due) this.sendPlay();
      }
    }
    if (this.seeking && this.value.ready && now >= this.seeking.deadline) { this.fail('seek'); return; }
    if (this.pausing && now >= this.pausing.deadline) {
      // A player that cannot acknowledge Pause must not leave audio running.
      const failure = this.value.failure ?? 'pause';
      this.detach(); this.fail(failure); return;
    }
    if (!this.value.intent || this.attempt) return;
    if (this.hasPlayed && now - this.lastProgressAt >= PLAYBACK_LIMITS.staleMs) {
      if (this.stalledAt === null) this.stalledAt = this.lastProgressAt;
      this.publish({ phase: 'buffering' });
    }
    if (this.stalledAt !== null && now - this.stalledAt >= PLAYBACK_LIMITS.interruptedMs) this.fail('interrupted');
  }
  setHidden(hidden: boolean): void {
    if (hidden === this.hidden) return;
    this.hidden = hidden;
    if (hidden) { this.log('hidden'); return; }
    const shouldResume = this.value.intent;
    // Do not interpret background silence as a visible stall or a user pause.
    this.resetEvidence();
    if (shouldResume && this.attempt) {
      // A visibility transition is a NEW bounded attempt, never a retry loop.
      this.attempt = null;
    }
    this.sample();
    if (shouldResume && this.value.phase !== 'playing' && this.value.phase !== 'ended' && this.value.phase !== 'blocked' && this.value.phase !== 'error') this.play();
    this.log('visible');
  }
}

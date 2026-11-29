import { describe, it } from 'vitest';
import { strict as assert } from 'node:assert';
import { PlaybackEngine, PLAYBACK_LIMITS, type MediaObservation, type MusicPlayerPort } from './playback-engine';

const A = { id: 'a', videoId: 'video-a', duration: 177 };
const B = { id: 'b', videoId: 'video-b', duration: 220 };
function rig(seconds = 0) {
  let now = 100_000;
  const commands: string[] = [];
  const ended: number[] = [];
  let observation: MediaObservation = { videoId: A.videoId, state: 5, current: seconds, duration: A.duration, source: 'poll' };
  const port: MusicPlayerPort = {
    read: () => ({ ...observation }),
    load: (id, start) => { commands.push(`load:${id}:${start}`); },
    cue: (id, start) => { commands.push(`cue:${id}:${start}`); },
    play: () => { commands.push('play'); }, pause: () => { commands.push('pause'); },
    seek: (s) => { commands.push(`seek:${s}`); }, volume: (v) => { commands.push(`volume:${v}`); },
  };
  const engine = new PlaybackEngine(A, seconds, 60, () => now, (s) => ended.push(s.session));
  return { engine, commands, ended, port,
    attach: () => engine.attach(port, engine.getSnapshot().mount),
    set: (patch: Partial<MediaObservation>) => { observation = { ...observation, ...patch }; },
    emit: (patch: Partial<MediaObservation> = {}) => { observation = { ...observation, ...patch }; engine.observe(observation); },
    advance: (ms: number, poll = true) => { now += ms; if (poll) engine.tick(); },
    start: () => { engine.play(); engine.attach(port, engine.getSnapshot().mount); observation = { ...observation, state: 1 }; engine.observe(observation); },
  };
}

describe('PlaybackEngine integration sequences', () => {
  it('retains provider error codes locally while rejecting errors from a disposed iframe mount', () => {
    const r = rig();
    r.engine.enableTrace(true);
    r.start();
    const oldMount = r.engine.getSnapshot().mount;
    r.engine.unavailable(oldMount, 150);
    assert.equal(r.engine.getSnapshot().failure, 'unavailable');
    assert.ok(r.engine.getTrace().some((event) => event.event === 'youtube-error:150'));
    r.engine.play(); r.attach(); r.emit({ state: 1 });
    const before = r.engine.getTrace().length;
    r.engine.unavailable(oldMount, 153);
    assert.equal(r.engine.getSnapshot().isPlaying, true);
    assert.equal(r.engine.getTrace().length, before);
  });

  it('prepares a saved position with cue, then sends Play within the later gesture', () => {
    const r = rig(37);
    r.engine.prepare(); r.attach(); r.emit({ state: 5, current: 37 });
    assert.equal(r.engine.getSnapshot().engaged, false);
    assert.equal(r.engine.getSnapshot().intent, false);
    assert.deepEqual(r.commands, ['volume:60', 'cue:video-a:37', 'pause']);
    r.engine.play();
    assert.equal(r.commands.at(-1), 'play');
    assert.equal(r.commands.filter((c) => c.startsWith('load:')).length, 0);
  });

  it.each([-1, 3, 5])('loading state %s cannot acknowledge repeat before the old playing position arrives', (state) => {
    const r = rig(); r.start(); r.emit({ current: 175 });
    r.engine.select(A, 0, true, true);
    r.emit({ state, current: 0 });
    r.advance(250, false); r.emit({ state: 1, current: 175 });
    r.advance(250, false); r.emit({ state: 0, current: 177 });
    assert.equal(r.engine.getSnapshot().currentTime, 0);
    assert.equal(r.engine.getSnapshot().isPlaying, false);
    assert.equal(r.ended.length, 0);
    r.advance(250, false); r.emit({ state: 1, current: 0.1 });
    assert.equal(r.engine.getSnapshot().isPlaying, true);
  });

  it('restores a saved position without autoplay or an iframe', () => {
    const r = rig(7); r.advance(60_000);
    assert.equal(r.engine.getSnapshot().currentTime, 7);
    assert.equal(r.engine.getSnapshot().attached, false);
    assert.equal(r.engine.getSnapshot().canPause, false);
    assert.deepEqual(r.commands, []);
  });
  it('a pending play exposes Pause/cancel rather than a misleading Play', () => {
    const r = rig(); r.engine.play();
    assert.equal(r.engine.getSnapshot().phase, 'loading');
    assert.equal(r.engine.getSnapshot().canPause, true);
    assert.equal(r.engine.getSnapshot().isPlaying, false);
    r.engine.toggle(); assert.equal(r.engine.getSnapshot().intent, false);
  });
  it('does not project the reported 0:07 when a native pause is observed', () => {
    const r = rig(7); r.start(); r.emit({ state: 2 });
    for (let i = 0; i < 32; i++) r.advance(250);
    assert.equal(r.engine.getSnapshot().currentTime, 7);
    assert.equal(r.engine.getSnapshot().phase, 'paused');
    assert.equal(r.engine.getSnapshot().canPause, false);
  });
  it('cannot use timer ticks as evidence of progress', () => {
    const r = rig(7); r.start();
    for (let i = 0; i < 20; i++) r.advance(250);
    assert.equal(r.engine.getSnapshot().currentTime, 7);
    assert.equal(r.engine.getSnapshot().isPlaying, false);
    assert.equal(r.engine.getSnapshot().phase, 'buffering');
  });
  it('a cached PLAYING plateau reaches one stable interruption, not perpetual recovery', () => {
    const r = rig(7); r.start();
    for (let i = 0; i < 60; i++) r.advance(250);
    assert.equal(r.engine.getSnapshot().phase, 'error');
    assert.equal(r.engine.getSnapshot().intent, false);
    assert.equal(r.engine.getSnapshot().currentTime, 7);
  });
  it('accepts continuing media progress atomically with a playing phase', () => {
    const r = rig(7); r.start(); r.emit({ state: 2 });
    r.advance(250, false); r.emit({ current: 7.25 });
    r.advance(250, false); r.emit({ current: 7.5 });
    r.advance(250, false); r.emit({ current: 7.75 });
    const s = r.engine.getSnapshot();
    assert.equal(s.isPlaying, true); assert.equal(s.canPause, true); assert.equal(s.currentTime, 7.75);
  });
  it('does not mistake one paused position jump for playback', () => {
    const r = rig(7); r.start(); r.emit({ state: 2 });
    r.advance(250, false); r.emit({ current: 70 }); r.advance(250); r.advance(250);
    assert.equal(r.engine.getSnapshot().phase, 'paused');
    assert.equal(r.engine.getSnapshot().isPlaying, false);
  });
  it('callback and poll duplicates cannot confirm a media-clock trend twice', () => {
    const r = rig(7); r.start(); r.emit({ state: 2 });
    r.advance(250, false); r.emit({ current: 7.25 });
    for (let i = 0; i < 5; i++) r.emit({ source: 'event' });
    assert.equal(r.engine.getSnapshot().phase, 'paused');
  });
  it('native pause after settled playback never schedules another play', () => {
    const r = rig(); r.start(); const before = r.commands.length; r.emit({ state: 2 });
    for (let i = 0; i < 40; i++) r.advance(250);
    assert.deepEqual(r.commands.slice(before), []);
  });
  it('retry attempts cannot move the acknowledgement deadline or starve a pause', () => {
    const r = rig(); r.engine.play(); r.attach(); r.set({ state: 2 });
    for (let i = 0; i < 48; i++) { r.advance(250); if (i < 30) r.engine.play(); }
    assert.equal(r.commands.filter((c) => c === 'play' || c.startsWith('load:')).length, 3);
    assert.equal(r.engine.getSnapshot().intent, false);
    assert.equal(r.engine.getSnapshot().phase, 'error');
  });
  it('counts repeated iframe attachments against the outstanding command limit', () => {
    const r = rig(); r.engine.play(); r.attach();
    for (let i = 0; i < 4; i++) { r.engine.releasePort(r.engine.getSnapshot().mount); r.attach(); }
    assert.equal(r.commands.filter((c) => c === 'play' || c.startsWith('load:')).length,
      PLAYBACK_LIMITS.maxPlayCommands);
    r.advance(PLAYBACK_LIMITS.acknowledgeMs);
    assert.equal(r.engine.getSnapshot().failure, 'startup');
  });
  it('bounds startup without readiness', () => {
    const r = rig(); r.engine.play(); r.advance(PLAYBACK_LIMITS.startupMs);
    assert.equal(r.engine.getSnapshot().failure, 'startup');
    assert.equal(r.commands.length, 0);
  });
  it('explicit Retry after failed readiness creates a new iframe generation', () => {
    const r = rig(); r.engine.play(); const mount = r.engine.getSnapshot().mount;
    r.advance(PLAYBACK_LIMITS.startupMs); r.engine.play();
    assert.ok(r.engine.getSnapshot().mount > mount);
    assert.equal(r.engine.getSnapshot().canPause, true);
  });
  it('pause-before-ready cues instead of autoplaying when the API finally loads', () => {
    const r = rig(14); r.engine.play(); r.engine.pause(); r.attach();
    assert.equal(r.commands.filter((c) => c === 'play' || c.startsWith('load:')).length, 0);
    assert.ok(r.commands.includes('cue:video-a:14'));
    assert.equal(r.engine.getSnapshot().intent, false);
  });
  it('does not time out a nonzero cued resume that has not been asked to play', () => {
    const r = rig(14); r.engine.play(); r.engine.pause(); r.attach(); r.set({ state: 5, current: 0 });
    r.advance(8000);
    assert.equal(r.engine.getSnapshot().phase, 'paused');
    assert.equal(r.engine.getSnapshot().currentTime, 14);
  });
  it('pause cancels every remaining startup retry', () => {
    const r = rig(); r.engine.play(); r.attach(); r.engine.pause(); r.set({ state: 2 });
    const before = r.commands.length;
    for (let i = 0; i < 50; i++) r.advance(250);
    assert.ok(!r.commands.slice(before).some((c) => c === 'play'));
    assert.equal(r.engine.getSnapshot().phase, 'paused');
  });
  it('a late PLAYING callback cannot defeat a pending explicit Pause', () => {
    const r = rig(); r.start(); r.engine.pause(); r.emit({ state: 1, current: 0.25 });
    assert.equal(r.engine.getSnapshot().phase, 'paused');
    assert.equal(r.engine.getSnapshot().intent, false);
  });
  it('removes an uncooperative player when Pause cannot be acknowledged', () => {
    const r = rig(); r.start(); r.engine.pause(); r.advance(1600);
    assert.equal(r.engine.getSnapshot().attached, false);
    assert.equal(r.engine.getSnapshot().failure, 'pause');
  });
  it('handles autoplay blocking explicitly and accepts a new user play', () => {
    const r = rig(); r.engine.play(); r.attach();
    r.engine.blocked(r.engine.getSnapshot().mount, A.videoId);
    assert.equal(r.engine.getSnapshot().phase, 'blocked');
    assert.equal(r.engine.getSnapshot().canPause, false);
    r.engine.play(); r.emit({ state: 1 });
    assert.equal(r.engine.getSnapshot().isPlaying, true);
  });
  it('does not immediately erase a blocked/error notice on the pause acknowledgement', () => {
    const r = rig(); r.engine.play(); r.attach(); r.engine.blocked(r.engine.getSnapshot().mount, A.videoId);
    r.emit({ state: 2 }); r.advance(250);
    assert.equal(r.engine.getSnapshot().phase, 'blocked');
    assert.equal(r.engine.getSnapshot().failure, 'autoplay');
  });
  it('ignores old-iframe readiness, errors and observations after detach', () => {
    const r = rig(); r.start(); const old = r.engine.getSnapshot().mount; r.engine.detach();
    r.engine.attach(r.port, old); r.engine.unavailable(old); r.engine.blocked(old, A.videoId);
    r.engine.observe({ videoId: A.videoId, state: 1, current: 20, duration: 177, source: 'event' }, old);
    assert.equal(r.engine.getSnapshot().attached, false);
    assert.equal(r.engine.getSnapshot().currentTime, 0);
  });
  it('loads a new track into the same ready iframe, only once', () => {
    const r = rig(); r.start(); const mount = r.engine.getSnapshot().mount;
    r.engine.select(B, 0, true); r.engine.select(B, 0, true);
    assert.equal(r.engine.getSnapshot().mount, mount);
    assert.equal(r.commands.filter((c) => c === 'load:video-b:0').length, 1);
  });
  it('loads and explicitly plays a selected track before returning from the user command', () => {
    const r = rig(); r.start(); r.engine.pause(); r.emit({ state: 2 });
    const before = r.commands.length;
    r.engine.select(B, 0, true);
    assert.deepEqual(r.commands.slice(before), ['load:video-b:0', 'play']);
    r.set({ videoId: B.videoId, state: 2, current: 0, duration: B.duration });
    for (let i = 0; i < 48; i++) r.advance(250);
    assert.equal(r.commands.slice(before).filter((c) => c === 'play' || c.startsWith('load:')).length,
      PLAYBACK_LIMITS.maxPlayCommands);
  });
  it('does not send Play after a synchronous Pause during load', () => {
    const r = rig(); r.start();
    const load = r.port.load;
    r.port.load = (id, seconds) => { load(id, seconds); r.engine.pause(); };
    const before = r.commands.length;
    r.engine.select(B, 0, true);
    assert.deepEqual(r.commands.slice(before), ['load:video-b:0', 'pause']);
    assert.equal(r.engine.getSnapshot().intent, false);
  });
  it('does not apply A time, duration or ended to a selected B', () => {
    const r = rig(); r.start(); r.engine.select(B, 0, true);
    r.emit({ current: 177, state: 0 });
    assert.equal(r.engine.getSnapshot().currentTime, 0);
    assert.equal(r.engine.getSnapshot().duration, 220);
    assert.equal(r.ended.length, 0);
  });
  it('does not assume an unidentified observation belongs to the requested track', () => {
    const r = rig(); r.start(); r.emit({ videoId: null, current: 50 });
    assert.equal(r.engine.getSnapshot().currentTime, 0);
  });
  it('does not let an old-video autoplay-block callback stop B', () => {
    const r = rig(); r.start(); r.engine.select(B, 0, true);
    r.engine.blocked(r.engine.getSnapshot().mount, A.videoId);
    assert.equal(r.engine.getSnapshot().phase, 'loading');
  });
  it('does not advance on a near-end paused state', () => {
    const r = rig(176); r.start(); r.emit({ state: 2 });
    assert.equal(r.ended.length, 0); assert.equal(r.engine.getSnapshot().phase, 'paused');
  });
  it('delivers an actual ended event exactly once per session', () => {
    const r = rig(176); r.start(); r.emit({ state: 0, current: 177 }); r.emit({ state: 0 });
    assert.equal(r.ended.length, 1); assert.equal(r.engine.getSnapshot().phase, 'ended');
    assert.equal(r.engine.getSnapshot().canPause, false);
  });
  it('repeat-one rejects an old EOF plateau until the start is acknowledged', () => {
    const r = rig(176); r.start(); r.emit({ state: 0, current: 177 }); r.engine.play();
    r.emit({ state: 0, current: 177 });
    assert.equal(r.ended.length, 1); assert.equal(r.engine.getSnapshot().currentTime, 0);
    r.emit({ state: 1, current: 0.1 });
    r.advance(250, false); r.emit({ state: 1, current: 176.9 });
    r.emit({ state: 0, current: 177 });
    assert.equal(r.ended.length, 2);
  });
  it('seek backwards from near the end cannot trigger queue advance from old EOF', () => {
    const r = rig(176); r.start(); r.engine.seek(30); r.emit({ state: 0, current: 177 });
    assert.equal(r.ended.length, 0); assert.equal(r.engine.getSnapshot().currentTime, 30);
    r.emit({ state: 1, current: 30 });
    assert.equal(r.engine.getSnapshot().currentTime, 30);
  });
  it('a real seek to zero is accepted rather than mistaken for an autoplay-block zero', () => {
    const r = rig(60); r.start(); r.engine.seek(0); r.emit({ current: 0 });
    assert.equal(r.engine.getSnapshot().currentTime, 0);
  });
  it('preserves a nonzero resume while an unstarted player reports zero', () => {
    const r = rig(14); r.engine.play(); r.attach(); r.emit({ state: -1, current: 0 });
    assert.equal(r.engine.getSnapshot().currentTime, 14);
    r.emit({ state: 1, current: 14 }); assert.equal(r.engine.getSnapshot().isPlaying, true);
  });
  it('seeks while paused without restarting transport', () => {
    const r = rig(60); r.start(); r.engine.pause(); r.emit({ state: 2 }); r.engine.seek(30); r.emit({ current: 30 });
    assert.equal(r.engine.getSnapshot().currentTime, 30);
    assert.equal(r.engine.getSnapshot().intent, false);
  });
  it('leaves a paused seek pending until explicit Play, then acknowledges its target', () => {
    const r = rig(60); r.start(); r.engine.pause(); r.emit({ state: 2 });
    r.engine.seek(30); const before = r.commands.length;
    for (let i = 0; i < 48; i++) r.advance(250);
    assert.equal(r.engine.getSnapshot().phase, 'paused');
    assert.equal(r.engine.getSnapshot().failure, null);
    assert.equal(r.engine.getSnapshot().currentTime, 30);
    assert.deepEqual(r.commands.slice(before), []);
    r.engine.play();
    assert.deepEqual(r.commands.slice(before), ['seek:30', 'play']);
    r.advance(PLAYBACK_LIMITS.seekMs - 1);
    assert.equal(r.engine.getSnapshot().phase, 'loading');
    r.emit({ state: 1, current: 30 });
    assert.equal(r.engine.getSnapshot().phase, 'playing');
    assert.equal(r.engine.getSnapshot().currentTime, 30);
  });
  it('starts the deferred seek timeout on Play and retries the same target explicitly', () => {
    const r = rig(60); r.start(); r.engine.pause(); r.emit({ state: 2 }); r.engine.seek(30);
    r.advance(20_000); r.engine.play(); r.advance(PLAYBACK_LIMITS.seekMs);
    assert.equal(r.engine.getSnapshot().failure, 'seek');
    assert.equal(r.engine.getSnapshot().currentTime, 30);
    r.emit({ state: 2 });
    assert.equal(r.engine.getSnapshot().currentTime, 30);
    const before = r.commands.length; r.engine.play();
    assert.deepEqual(r.commands.slice(before), ['seek:30', 'play']);
    r.emit({ state: 1, current: 30 });
    assert.equal(r.engine.getSnapshot().phase, 'playing');
    assert.equal(r.engine.getSnapshot().failure, null);
  });
  it('accepts Pause at the old position while retaining a pending seek target', () => {
    const r = rig(60); r.start(); r.engine.seek(30); r.engine.pause(); r.emit({ state: 2 });
    r.advance(20_000);
    assert.equal(r.engine.getSnapshot().phase, 'paused');
    assert.equal(r.engine.getSnapshot().attached, true);
    assert.equal(r.engine.getSnapshot().currentTime, 30);
    r.engine.play(); r.emit({ state: 1, current: 30 });
    assert.equal(r.engine.getSnapshot().phase, 'playing');
  });
  it('rejects one stale backward sample, then accepts a sustained small correction', () => {
    const r = rig(30); r.start(); r.emit({ current: 29 });
    assert.equal(r.engine.getSnapshot().currentTime, 30);
    r.advance(250, false); r.emit({ current: 29.25 });
    assert.equal(r.engine.getSnapshot().currentTime, 29.25);
  });
  it('accepts a sustained large backward correction without waiting for catch-up', () => {
    const r = rig(60); r.start(); r.emit({ current: 20 });
    r.advance(250, false); r.emit({ current: 20.25 });
    assert.equal(r.engine.getSnapshot().currentTime, 20.25);
  });
  it('does not run polling, retries or time projection in a hidden tab', () => {
    const r = rig(7); r.engine.play(); r.attach(); r.engine.setHidden(true);
    const before = r.commands.length; r.advance(120_000);
    assert.equal(r.engine.getSnapshot().currentTime, 7);
    assert.equal(r.commands.length, before);
  });
  it('returning to a still-playing video does not spam Play or count hidden wall time', () => {
    const r = rig(7); r.start(); r.engine.setHidden(true); const before = r.commands.length;
    r.advance(60_000); r.set({ current: 20 }); r.engine.setHidden(false);
    assert.equal(r.engine.getSnapshot().currentTime, 20);
    assert.equal(r.commands.length, before);
  });
  it('background environmental pause gets one bounded visible-return attempt', () => {
    const r = rig(7); r.start(); r.engine.setHidden(true); r.emit({ state: 2 });
    assert.equal(r.engine.getSnapshot().intent, true);
    r.advance(60_000); r.engine.setHidden(false);
    assert.equal(r.engine.getSnapshot().phase, 'loading');
    for (let i = 0; i < 48; i++) r.advance(250);
    assert.equal(r.engine.getSnapshot().intent, false);
  });
  it('an explicit OS pause while hidden is never resumed on return', () => {
    const r = rig(7); r.start(); r.engine.setHidden(true); r.engine.pause(); r.emit({ state: 2 });
    const before = r.commands.length; r.advance(60_000); r.engine.setHidden(false);
    assert.equal(r.engine.getSnapshot().intent, false); assert.equal(r.commands.length, before);
  });
  it('volume changes preserve iframe, session and position', () => {
    const r = rig(7); r.start(); const s = r.engine.getSnapshot(); r.engine.setVolume(22);
    assert.equal(r.engine.getSnapshot().mount, s.mount);
    assert.equal(r.engine.getSnapshot().session, s.session);
    assert.equal(r.engine.getSnapshot().currentTime, 7);
    assert.equal(r.engine.getSnapshot().volume, 22);
  });
  it('returns a stable immutable snapshot on unchanged polls', () => {
    const r = rig(); r.start(); const s = r.engine.getSnapshot(); r.engine.sample();
    assert.equal(r.engine.getSnapshot(), s); assert.equal(Object.isFrozen(s), true);
  });
  it('notifies all surfaces from one already-coherent snapshot', () => {
    const r = rig(); const snapshots: ReturnType<PlaybackEngine['getSnapshot']>[] = [];
    r.engine.subscribe(() => snapshots.push(r.engine.getSnapshot())); r.start(); r.emit({ current: 0.25 }); r.engine.pause();
    for (const s of snapshots) {
      assert.equal(s.isPlaying, s.attached && s.intent && s.phase === 'playing');
      assert.equal(s.canPause, s.attached && s.intent && ['playing', 'buffering', 'loading'].includes(s.phase));
    }
  });
  it('bounds opt-in diagnostics and retains nothing when disabled', () => {
    const r = rig(); r.start(); assert.deepEqual(r.engine.getTrace(), []);
    r.engine.enableTrace(true);
    for (let i = 0; i < 1000; i++) r.emit({ current: i / 4 });
    assert.equal(r.engine.getTrace().length, PLAYBACK_LIMITS.traceEntries);
    r.engine.enableTrace(false); assert.deepEqual(r.engine.getTrace(), []);
  });
  it('contains player command exceptions rather than leaking to the page', () => {
    const r = rig(); r.port.load = () => { throw new Error('detached'); };
    r.engine.play(); assert.doesNotThrow(r.attach);
    assert.equal(r.engine.getSnapshot().phase, 'error');
  });
  it('does not reintroduce the old five-second slow-start cancellation on resume', () => {
    const r = rig(60); r.engine.play(); r.attach(); r.set({ state: -1, current: 0 });
    r.advance(6000);
    assert.equal(r.engine.getSnapshot().phase, 'loading');
    assert.equal(r.engine.getSnapshot().currentTime, 60);
    r.emit({ state: 1, current: 60 });
    assert.equal(r.engine.getSnapshot().phase, 'playing');
  });
  it('accepts Pause acknowledged by an already-ended player without an error', () => {
    const r = rig(176); r.start(); r.engine.pause(); r.emit({ state: 0, current: 177 });
    r.advance(2000);
    assert.equal(r.engine.getSnapshot().phase, 'paused');
    assert.equal(r.engine.getSnapshot().failure, null);
    assert.equal(r.ended.length, 0);
  });
  it('continues observing real media progress at native 4x playback speed', () => {
    const r = rig(); r.start();
    for (let i = 1; i < 25; i++) { r.advance(250, false); r.emit({ current: i }); }
    assert.equal(r.engine.getSnapshot().phase, 'playing');
    assert.equal(r.engine.getSnapshot().currentTime, 24);
  });

  it('a delayed PLAYING callback after Pause acknowledgement cannot revive a static clock', () => {
    const r = rig(7); r.start(); r.engine.pause(); r.emit({ state: 2 });
    r.advance(250, false); r.emit({ state: 1, source: 'event' });
    for (let i = 0; i < 10; i++) r.advance(250);
    assert.equal(r.engine.getSnapshot().intent, false);
    assert.equal(r.engine.getSnapshot().phase, 'paused');
    assert.equal(r.engine.getSnapshot().currentTime, 7);
  });
  it('a native external Play is adopted when the clock actually advances', () => {
    const r = rig(7); r.start(); r.engine.pause(); r.emit({ state: 2 });
    for (let i = 1; i <= 4; i++) { r.advance(250, false); r.emit({ state: 1, current: 7 + i / 4 }); }
    assert.equal(r.engine.getSnapshot().phase, 'playing');
    assert.equal(r.engine.getSnapshot().currentTime, 8);
  });
  it('late ended from A cannot finish B when getters already identify B near its start', () => {
    const r = rig(); r.start(); r.engine.select(B, 0, true);
    r.emit({ videoId: B.videoId, state: 1, current: 0, duration: B.duration });
    r.emit({ state: 0, current: 0.2, source: 'event' });
    assert.equal(r.ended.length, 0); assert.equal(r.engine.getSnapshot().phase, 'playing');
  });
  it('rejects a delayed ended callback at zero before new-track duration metadata arrives', () => {
    const r = rig(); r.start(); r.engine.select({ ...B, duration: 0 }, 0, true);
    r.emit({ videoId: B.videoId, state: 1, current: 0, duration: 0 });
    r.emit({ state: 0, current: 0, duration: 0, source: 'event' });
    assert.equal(r.ended.length, 0);
    assert.equal(r.engine.getSnapshot().phase, 'playing');
    assert.equal(r.engine.getSnapshot().currentTime, 0);
  });
  it('accepts a real EOF when an initially unknown track duration becomes available', () => {
    const r = rig(); r.start(); r.engine.select({ ...B, duration: 0 }, 0, true);
    r.emit({ videoId: B.videoId, state: 1, current: 0, duration: 0 });
    r.emit({ state: 0, current: 0, source: 'event' });
    r.advance(250, false); r.emit({ state: 1, current: 0.25 });
    r.advance(250, false); r.emit({ state: 1, current: 0.5 });
    r.advance(250, false); r.emit({ state: 0, current: 1, duration: 0, source: 'event' });
    assert.equal(r.ended.length, 0);
    r.emit({ state: 0, current: 1, duration: 1, source: 'poll' });
    r.emit({ state: 0, current: 1, duration: 1 });
    assert.equal(r.ended.length, 1);
    assert.equal(r.engine.getSnapshot().phase, 'ended');
    assert.equal(r.engine.getSnapshot().duration, 1);
  });
  it('does not mark a handoff duration as confirmed before observing actual progress', () => {
    const r = rig(); r.start();
    assert.equal(r.engine.getSnapshot().durationConfirmed, false);
    r.advance(250, false); r.emit({ current: 0.25 });
    r.advance(250, false); r.emit({ current: 0.5 });
    assert.equal(r.engine.getSnapshot().durationConfirmed, true);
  });

});

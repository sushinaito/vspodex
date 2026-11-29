import { describe, it } from 'vitest';
import { strict as assert } from 'node:assert';
import { createControllerRegistry, EMPTY_PLAYBACK, scopePlayback, type MusicController } from './playback-bridge-core';

function controller(calls: string[], id: string): MusicController<string> {
  return { play: () => { calls.push(`${id}:play`); }, playTrack: (track) => { calls.push(`${id}:${track}`); },
    togglePlay: () => { calls.push(`${id}:toggle`); }, next() {}, previous() {}, seek() {}, setVolume() {}, commitVolume() {} };
}
describe('controller ownership and queued commands', () => {
  it('delivers a cold play exactly once after registration', () => {
    const tasks: Array<() => void> = []; const calls: string[] = [];
    const bridge = createControllerRegistry<string>((fn) => tasks.push(fn), () => 0);
    bridge.play(); bridge.connect(controller(calls, 'a')); tasks.forEach((fn) => fn());
    assert.deepEqual(calls, ['a:play']);
  });
  it('does not drop a queued play during Strict Mode/owner replacement', () => {
    const tasks: Array<() => void> = []; const calls: string[] = [];
    const bridge = createControllerRegistry<string>((fn) => tasks.push(fn), () => 0);
    bridge.play(); const disconnect = bridge.connect(controller(calls, 'old')); disconnect();
    bridge.connect(controller(calls, 'new')); tasks.forEach((fn) => fn());
    assert.deepEqual(calls, ['new:play']);
  });
  it('old cleanup cannot disconnect the new owner', () => {
    const bridge = createControllerRegistry<string>(() => {}, () => 0); const calls: string[] = [];
    const old = bridge.connect(controller(calls, 'old')); bridge.connect(controller(calls, 'new'));
    assert.equal(old(), false); bridge.play(); assert.deepEqual(calls, ['new:play']);
  });
  it('keeps a pending play if a drain runs while no owner exists', () => {
    const tasks: Array<() => void> = []; const calls: string[] = [];
    const bridge = createControllerRegistry<string>((fn) => tasks.push(fn), () => 0);
    bridge.play(); bridge.connect(controller(calls, 'old'))(); tasks.shift()?.();
    bridge.connect(controller(calls, 'new')); tasks.shift()?.(); assert.deepEqual(calls, ['new:play']);
  });
  it('cancels a queued cold play on a second toggle', () => {
    const tasks: Array<() => void> = []; const calls: string[] = [];
    const bridge = createControllerRegistry<string>((fn) => tasks.push(fn), () => 0);
    bridge.toggle(); bridge.toggle(); bridge.connect(controller(calls, 'a')); tasks.forEach((fn) => fn());
    assert.deepEqual(calls, []);
  });
  it('retains selection ownership with a cold target through controller replacement', () => {
    const tasks: Array<() => void> = []; const calls: unknown[] = [];
    const bridge = createControllerRegistry<string>((fn) => tasks.push(fn), () => 0);
    bridge.play('A', { selection: 'prepared' });
    bridge.play('B', { selection: 'persisted' });
    bridge.connect(controller([], 'old'))();
    bridge.connect({ ...controller([], 'new'), playTrack: (...args) => calls.push(args) });
    tasks.forEach((fn) => fn());
    assert.deepEqual(calls, [['B', { selection: 'persisted' }]]);
  });
  it('retains only the latest explicit track target', () => {
    const tasks: Array<() => void> = []; const calls: string[] = [];
    const bridge = createControllerRegistry<string>((fn) => tasks.push(fn), () => 0);
    bridge.play('A'); bridge.play('B'); bridge.connect(controller(calls, 'owner')); tasks.forEach((fn) => fn());
    assert.deepEqual(calls, ['owner:B']);
  });
  it('close invalidates an undelivered play', () => {
    const tasks: Array<() => void> = []; const calls: string[] = [];
    const bridge = createControllerRegistry<string>((fn) => tasks.push(fn), () => 0);
    bridge.play(); bridge.cancel(); bridge.connect(controller(calls, 'a')); tasks.forEach((fn) => fn());
    assert.deepEqual(calls, []);
  });
  it('expires stale pending actions instead of unexpectedly playing after a long absence', () => {
    let now = 0; const tasks: Array<() => void> = []; const calls: string[] = [];
    const bridge = createControllerRegistry<string>((fn) => tasks.push(fn), () => now);
    bridge.play(); now = 26_000; bridge.connect(controller(calls, 'a')); tasks.forEach((fn) => fn());
    assert.deepEqual(calls, []);
  });
});
describe('track-scoped presentation contract', () => {
  const playingA = { ...EMPTY_PLAYBACK, trackId: 'A', isPlaying: true, canPause: true, canShowVideo: true,
    phase: 'playing' as const, currentTime: 7, duration: 177 };
  it('the selected B never borrows A progress, duration or toggle action', () => {
    const view = scopePlayback(playingA, 'B', 220);
    assert.equal(view.currentTime, 0); assert.equal(view.duration, 220);
    assert.equal(view.isPlaying, false); assert.equal(view.canPause, false);
    assert.equal(view.canShowVideo, false);
    assert.equal(view.seekable, false); assert.equal(view.isCurrent, false);
  });
  it('A receives one coherent live view', () => {
    const view = scopePlayback(playingA, 'A', 999);
    assert.equal(view.currentTime, 7); assert.equal(view.duration, 177);
    assert.equal(view.isPlaying, true); assert.equal(view.canPause, true); assert.equal(view.seekable, true);
    assert.equal(view.canShowVideo, true);
  });
  it('an old failure is not attributed to a newly displayed track', () => {
    const view = scopePlayback({ ...playingA, phase: 'blocked', failure: 'autoplay' }, 'B', 220);
    assert.equal(view.failure, null); assert.equal(view.phase, 'paused');
  });
  it('invalid fallback duration cannot produce a NaN progress width', () => {
    assert.equal(scopePlayback(EMPTY_PLAYBACK, 'B', Number.NaN).duration, 0);
  });
});

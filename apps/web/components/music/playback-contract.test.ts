import { describe, it } from 'vitest';
import { strict as assert } from 'node:assert';
import { PlaybackEngine, type MediaObservation, type MusicPlayerPort } from './playback-engine';
import { createControllerRegistry, EMPTY_PLAYBACK, scopePlayback, type MusicController, type PlaybackView } from './playback-bridge-core';

/** Test the actual engine -> controller registry -> track-scoped view contract,
 * not two independent predicates with incompatible expectations. Browser/React
 * lifecycle testing remains an explicit release gate in the design document. */
describe('music playback contract', () => {
  function rig() {
    let time = 100_000;
    const track = { id: 'a', videoId: 'video-a', duration: 177 };
    let sample: MediaObservation = { videoId: 'video-a', state: 1, current: 7, duration: 177, source: 'poll' };
    const engine = new PlaybackEngine(track, 7, 60, () => time);
    let view: PlaybackView = EMPTY_PLAYBACK;
    engine.subscribe(() => { view = { ...EMPTY_PLAYBACK, ...engine.getSnapshot() }; });
    const calls: string[] = [];
    const port: MusicPlayerPort = {
      read: () => sample, load: () => calls.push('load'), cue: () => calls.push('cue'),
      play: () => calls.push('play'), pause: () => calls.push('pause'), seek: () => calls.push('seek'), volume: () => {},
    };
    const registry = createControllerRegistry<typeof track>((fn) => fn(), () => time);
    const controller: MusicController<typeof track> = {
      play: () => engine.play(), playTrack: (next) => { engine.select(next, 0, true); engine.play(); },
      togglePlay: () => engine.toggle(), seek: (s) => engine.seek(s), next: () => {}, previous: () => {},
      setVolume: (v) => engine.setVolume(v), commitVolume: () => {},
    };
    registry.connect(controller); registry.play(); engine.attach(port, engine.getSnapshot().mount); engine.sample();
    return { engine, registry, calls, view: () => view,
      read: (patch: Partial<MediaObservation>, ms = 250) => { time += ms; sample = { ...sample, ...patch }; engine.tick(); },
    };
  }
  it('the screenshot sequence never yields Play plus timer-generated progress', () => {
    const r = rig(); r.read({ state: 2 });
    for (let i = 0; i < 40; i++) {
      r.read({});
      const hero = scopePlayback(r.view(), 'a', 177);
      const mini = scopePlayback(r.view(), 'a', 177);
      assert.equal(hero.canPause, false);
      assert.equal(hero.currentTime, 7);
      assert.deepEqual(hero, mini);
    }
  });
  it('an advancing media clock flips the control and position in the same publication', () => {
    const r = rig(); r.read({ state: 2 });
    for (let i = 1; i <= 12; i++) {
      r.read({ current: 7 + i / 4 });
      const hero = scopePlayback(r.view(), 'a', 177);
      if (hero.currentTime > 7) assert.equal(hero.canPause, true);
    }
    assert.equal(r.view().currentTime, 10);
  });
  it('a selected B never borrows A progress, error or seek permission', () => {
    const r = rig(); r.read({ current: 7.25 });
    const pending = scopePlayback(r.view(), 'b', 220);
    assert.equal(pending.currentTime, 0); assert.equal(pending.duration, 220);
    assert.equal(pending.canPause, false); assert.equal(pending.seekable, false);
    r.registry.play({ id: 'b', videoId: 'video-b', duration: 220 });
    r.read({ state: 0, current: 177 });
    assert.equal(r.view().trackId, 'b'); assert.equal(r.view().currentTime, 0);
    assert.equal(r.view().phase, 'loading');
  });
  it('a real OS pause during backgrounding survives the visible-return path', () => {
    const r = rig(); const playsBeforePause = r.calls.filter((c) => c === 'play').length;
    r.engine.setHidden(true); r.registry.toggle();
    r.read({ state: 2 }, 60_000); r.engine.setHidden(false);
    assert.equal(r.view().canPause, false); assert.equal(r.view().currentTime, 7);
    assert.equal(r.calls.filter((c) => c === 'play').length, playsBeforePause);
  });
});

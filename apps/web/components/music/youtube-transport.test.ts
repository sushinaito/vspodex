import { describe, it } from 'vitest';
import { strict as assert } from 'node:assert';
import type { YouTubeIframePlayer } from '@/lib/youtube/iframe-api';
import { musicPlayerPort, readMusicObservation } from './youtube-transport';

function player(patch: Partial<YouTubeIframePlayer> = {}): YouTubeIframePlayer {
  return { getVideoData: () => ({ video_id: 'a' }), getCurrentTime: () => 7, getDuration: () => 177,
    getPlayerState: () => 1, ...patch } as YouTubeIframePlayer;
}
describe('official YouTube transport adapter', () => {
  it('samples state and time together', () => {
    assert.deepEqual(readMusicObservation(player()), { videoId: 'a', current: 7, duration: 177, state: 1, source: 'poll' });
  });
  it('uses the callback state rather than immediately overwriting it with a cached getter', () => {
    assert.equal(readMusicObservation(player(), 2)?.state, 2);
    assert.equal(readMusicObservation(player(), 2)?.source, 'event');
  });
  it('uses the documented video URL when video data is unavailable', () => {
    assert.equal(readMusicObservation(player({ getVideoData: undefined, getVideoUrl: () => 'https://www.youtube.com/watch?v=b' }))?.videoId, 'b');
  });
  it('handles an embed URL fallback', () => {
    assert.equal(readMusicObservation(player({ getVideoData: undefined, getVideoUrl: () => 'https://www.youtube.com/embed/b' }))?.videoId, 'b');
  });
  it('does not invent an expected video id during handoff', () => {
    assert.equal(readMusicObservation(player({ getVideoData: undefined }))?.videoId, null);
  });
  it('tolerates getters missing or throwing during attachment', () => {
    assert.equal(readMusicObservation({} as YouTubeIframePlayer), null);
    assert.equal(readMusicObservation(player({ getCurrentTime: () => { throw new Error('partial'); } })), null);
  });
  it('retains raw zero for the controller to interpret in command context', () => {
    assert.equal(readMusicObservation(player({ getCurrentTime: () => 0 }))?.current, 0);
  });
  it('does not load/autoplay as a fallback when cue is unavailable', () => {
    let loads = 0;
    const port = musicPlayerPort(player({ loadVideoById: () => { loads++; } }));
    assert.throws(() => port.cue('a', 7)); assert.equal(loads, 0);
  });
  it('uses one official command per operation, without duplicate raw messages', () => {
    const calls: unknown[] = [];
    const port = musicPlayerPort(player({ loadVideoById: (args) => calls.push(args),
      cueVideoById: (args) => calls.push(args), playVideo: () => calls.push('play'), pauseVideo: () => calls.push('pause'),
      seekTo: (seconds, ahead) => calls.push([seconds, ahead]) }));
    port.load('b', 0); port.cue('b', 7); port.play(); port.pause(); port.seek(9);
    assert.deepEqual(calls, [{ videoId: 'b', startSeconds: 0 }, { videoId: 'b', startSeconds: 7 }, 'play', 'pause', [9, true]]);
  });
});

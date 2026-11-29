import { describe, expect, it } from 'vitest';
import { isMusicPlaybackRoute, isMusicControlRoute } from './routes';

describe('isMusicPlaybackRoute', () => {

  it('does not match sibling routes that only share the prefix', () => {
    expect(isMusicPlaybackRoute('/musicology')).toBe(false);
  });
});

describe('paused player preparation routes', () => {
  it('prepares only on pages with music transport controls', () => {
    for (const path of ['/music', '/en/music', '/music/artist/test', '/playlist']) {
      expect(isMusicControlRoute(path)).toBe(true);
    }
    for (const path of ['/', '/settings', '/watch/youtube/test', '/clips', '/channels']) {
      expect(isMusicControlRoute(path)).toBe(false);
    }
  });
});
